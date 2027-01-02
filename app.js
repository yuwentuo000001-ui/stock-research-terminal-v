/* 股票投研看板 —— 纯静态前端，无构建步骤。数据来自 data/config.json 与 data/stocks.json。 */
(function () {
  "use strict";

  // 个股页模块（宏观模块已拆分到「宏观数据」一级 Tab，旧布局中残留的 fomc/nfp/cpi/pce 会被自动忽略）
  var MODULES = ["price", "valuation", "financials", "analysis", "sec", "news"];
  var TABS = ["today", "overview", "stocks", "screener", "macro", "calendar"];
  var STOCK_SUBS = { market: ["price", "valuation"], earnings: ["financials", "analysis"], filings: ["sec", "news"] };
  var STOCK_SUB_LABELS = { market: "行情估值", earnings: "财报分析", filings: "公告新闻" };
  var MACRO_SUBS = ["overview", "fomc", "nfp", "cpi", "pce"];
  var MACRO_SUB_LABELS = { overview: "宏观全景", fomc: "美联储 FOMC", nfp: "美国非农 NFP", cpi: "美国通胀 CPI", pce: "美国通胀 PCE" };
  var LS_TABS = "stockdash.tabs.v1";
  var MODULE_TITLES = { price: "股价波动", financials: "财报数据", analysis: "财报档案 · 分公司卡片", valuation: "估值与催化", news: "情报搜集", sec: "SEC 官方公告", overview: "宏观全景", fomc: "美联储 FOMC 会议", nfp: "美国非农数据（NFP）", cpi: "美国 CPI 通胀数据", pce: "美国 PCE 通胀数据" };
  var LS_LAYOUT = "stockdash.layout.v1";
  var LS_THEME = "stockdash.theme";
  var LS_PRICEMODE = "stockdash.priceMode";
  var LS_WATCHLIST = "stockdash.watchlist.v1";
  var LS_PINS_LEGACY = "stockdash.pins.v1";
  var TV_BASE = "https://s3.tradingview.com/external-embedding/";
  var PALETTE = ["--c1", "--c2", "--c3", "--c4", "--c5", "--c6"];

  var state = {
    config: null,
    data: null,
    stocks: [],
    view: null,          // ticker 或 "TODAY" / "ALL" / "MACRO"
    order: MODULES.slice(),
    hidden: {},
    collapsed: {},
    cols: "2",
    theme: null,
    range: "1Y",
    metric: "price",
    priceMode: "kline",  // kline = 交互 K 线（原生绘制，默认），tv = TradingView（仅美股）
    cmpRange: "1Y",
    finMode: "rev",
    newsFilter: "全部",
    sortKey: null,
    sortDir: -1,
    dragId: null,
    tab: "today",          // today | overview | stocks | screener | macro | calendar
    stockSub: "market",    // market | earnings | filings
    macroSub: "overview",  // overview | fomc | nfp | cpi | pce
    lastStock: null
  };

  // ---------------------------------------------------------------- utils
  function $(sel, root) { return (root || document).querySelector(sel); }
  function esc(s) {
    return String(s === null || s === undefined ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function isNum(v) { return typeof v === "number" && isFinite(v); }
  function fmtPrice(v, cur) {
    if (!isNum(v)) return "—";
    if (cur === "KRW") return "₩" + Math.round(v).toLocaleString("en-US");
    if (cur === "HKD") return "HK$" + v.toFixed(v < 1 ? 3 : 2);
    if (cur === "CNY") return "CN¥" + v.toFixed(2);
    return "$" + v.toFixed(v < 1 ? 3 : 2);
  }
  function fmtPct(v) {
    if (!isNum(v)) return "—";
    var s = v > 0 ? "+" : v < 0 ? "−" : "";
    return s + Math.abs(v).toFixed(2) + "%";
  }
  function pctClass(v) { return !isNum(v) || v === 0 ? "" : v > 0 ? "up" : "down"; }
  function fmtDate(d) {
    if (!d) return "";
    var p = String(d).split("-");
    return p.length === 3 ? p[0] + "/" + Number(p[1]) + "/" + Number(p[2]) : d;
  }
  function fmtShortDate(d) {
    var p = String(d).split("-");
    return p.length === 3 ? Number(p[1]) + "/" + Number(p[2]) : d;
  }
  function fmtAxis(v, cur) {
    if (cur === "KRW") return (v / 10000).toFixed(v >= 1e6 ? 0 : 1) + "万";
    return Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1);
  }
  function sliceRange(pts, range) {
    var n = range === "3M" ? 14 : range === "6M" ? 27 : 53;
    return pts.slice(Math.max(0, pts.length - n));
  }
  function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
  function safeUrl(u) { return /^https?:\/\//i.test(u || "") ? u : "#"; }
  function bjToday() {
    try {
      var s = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    } catch (e) {}
    return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  }
  function fmtBjTime(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    try {
      return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(d).replace(/\//g, "-");
    } catch (e) { return String(iso); }
  }
  function translateUrl(u, lang) {
    if (!u || safeUrl(u) === "#") return "#";
    return "https://translate.google.com/translate?sl=" + encodeURIComponent(lang || "en") + "&tl=zh-CN&u=" + encodeURIComponent(u);
  }
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return fallbackCopyText(text); });
    }
    return Promise.resolve(fallbackCopyText(text));
  }
  function fallbackCopyText(text) {
    try {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand && document.execCommand("copy");
      document.body.removeChild(ta);
      return !!ok;
    } catch (e) { return false; }
  }
  var FOCUSABLE_SEL = 'a[href],area[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
  function isFocusableVisible(el) {
    if (!el || el.disabled || el.hidden) return false;
    if (el.closest && el.closest("[hidden]")) return false;
    if (el.getAttribute && el.getAttribute("tabindex") === "-1") return false;
    if (typeof el.offsetParent !== "undefined" && el.offsetParent === null) {
      try {
        if (typeof getComputedStyle === "function") {
          var cs = getComputedStyle(el);
          if (cs && (cs.display === "none" || cs.visibility === "hidden")) return false;
        }
      } catch (err) {}
    }
    return true;
  }
  function trapModalFocus(modalEl, e) {
    if (!modalEl || modalEl.hidden || !e || e.key !== "Tab") return;
    var root = (modalEl.querySelector && modalEl.querySelector(".em-dialog")) || modalEl;
    var list = root.querySelectorAll ? Array.prototype.slice.call(root.querySelectorAll(FOCUSABLE_SEL)).filter(isFocusableVisible) : [];
    if (!list.length) {
      if (e.preventDefault) e.preventDefault();
      return;
    }
    var first = list[0], last = list[list.length - 1];
    var active = document.activeElement;
    if (e.shiftKey) {
      if (!active || active === first || (root.contains && !root.contains(active))) {
        if (e.preventDefault) e.preventDefault();
        if (last && last.focus) last.focus();
      }
    } else {
      if (!active || active === last || (root.contains && !root.contains(active))) {
        if (e.preventDefault) e.preventDefault();
        if (first && first.focus) first.focus();
      }
    }
  }
  function handleModalKeydown(modalEl, e, onClose) {
    if (!modalEl || modalEl.hidden || !e) return;
    if (e.key === "Escape") {
      if (typeof onClose === "function") onClose();
      return;
    }
    if (e.key === "Tab") trapModalFocus(modalEl, e);
  }

  function fmtUpdated(iso) {
    if (!iso) return "数据更新时间未知";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "数据更新于 " + iso;
    try {
      var s = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
      return "数据更新 " + s.replace(/\//g, "-") + "（北京时间）";
    } catch (e) { return "数据更新 " + iso; }
  }
  function fmtUpdatedShort(iso) {
    if (!iso) return "更新时间未知";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "更新 " + String(iso).slice(5, 16);
    try {
      var s = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
      return "更新 " + s.replace(/\//g, "-");
    } catch (e) { return "更新 " + String(iso).slice(5, 16); }
  }

  // ---------------------------------------------------------------- persistence
  function loadPriceMode() {
    try {
      var m = localStorage.getItem(LS_PRICEMODE);
      // 旧版本保存的 live（TradingView 默认）/ history 一律迁移到新的「交互 K 线」
      if (m === "tv") state.priceMode = "tv";
      else {
        state.priceMode = "kline";
        if (m === "live" || m === "history") localStorage.setItem(LS_PRICEMODE, "kline");
      }
    } catch (e) {}
  }
  function savePriceMode() {
    try { localStorage.setItem(LS_PRICEMODE, state.priceMode); } catch (e) {}
  }

  // ---------------------------------------------------------------- TradingView
  var SUFFIX_EXCHANGE = { KS: "KRX", KQ: "KRX", HK: "HKEX", T: "TSE", TW: "TWSE", TWO: "TPEX", SS: "SSE", SZ: "SZSE", BJ: "BSE", L: "LSE" };
  // 实测：KRX、HKEX、TSE、SSE、SZSE、BSE 的行情因交易所授权限制无法在 TradingView 免费嵌入组件中显示
  var TV_UNSUPPORTED = ["KRX", "HKEX", "TSE", "SSE", "SZSE", "BSE"];
  function tvUnsupported(s) {
    var sym = tvSymbolOf(s);
    var i = sym.indexOf(":");
    return i > 0 && TV_UNSUPPORTED.indexOf(sym.slice(0, i).toUpperCase()) >= 0;
  }

  function tvSymbolOf(s) {
    if (s.tvSymbol) return String(s.tvSymbol).trim();
    var t = String(s.ticker || "").trim().toUpperCase();
    var i = t.lastIndexOf(".");
    if (i > 0) {
      var code = t.slice(0, i), ex = SUFFIX_EXCHANGE[t.slice(i + 1)];
      if (ex) return ex + ":" + (ex === "HKEX" ? (code.replace(/^0+/, "") || code) : code);
    }
    return t;
  }

  // TradingView 嵌入脚本通过 innerHTML 插入不会执行，必须动态创建 script 节点。
  // 每次渲染都会重建容器，旧的 iframe 与脚本随旧 DOM 一起移除，因此不会重复堆叠。
  function mountTvWidget(container, file, config, onFail) {
    if (!container) return;
    container.innerHTML = "";
    var w = document.createElement("div");
    w.className = "tradingview-widget-container__widget";
    container.appendChild(w);
    var sc = document.createElement("script");
    sc.type = "text/javascript";
    sc.src = TV_BASE + file;
    sc.async = true;
    sc.text = JSON.stringify(config);
    var failed = false;
    function fail() {
      if (failed || !container.isConnected) return;
      failed = true;
      if (onFail) onFail();
    }
    sc.onerror = fail;
    container.appendChild(sc);
    // 若一段时间后仍未生成 iframe（脚本被拦截或网络不可用），提示并引导切换到历史复盘
    setTimeout(function () {
      if (container.isConnected && !container.querySelector("iframe")) fail();
    }, 15000);
  }

  function mountAdvancedChart(s) {
    var box = document.getElementById("tv-chart");
    if (!box) return;
    mountTvWidget(box, "embed-widget-advanced-chart.js", {
      autosize: true,
      symbol: tvSymbolOf(s),
      interval: "D",
      timezone: "Asia/Shanghai",
      theme: currentTheme(),
      style: "1",
      locale: "zh_CN",
      hide_side_toolbar: true,
      hide_legend: true,
      hide_volume: false,
      allow_symbol_change: false,
      calendar: false,
      support_host: "https://www.tradingview.com"
    }, function () {
      var msg = document.getElementById("tv-fallback");
      if (msg) msg.hidden = false;
    });
  }

  function mountTickerTape() {
    var box = document.getElementById("tv-tape");
    if (!box) return;
    var symbols = state.stocks.filter(function (x) { return !x.preview; }).map(function (x) {
      return { proName: tvSymbolOf(x), title: x.name || x.ticker };
    });
    if (!symbols.length) return;
    mountTvWidget(box, "embed-widget-ticker-tape.js", {
      symbols: symbols,
      showSymbolLogo: true,
      isTransparent: false,
      displayMode: "regular",
      colorTheme: currentTheme(),
      locale: "zh_CN"
    }, function () {
      var wrap = document.getElementById("tv-tape-wrap");
      if (wrap) wrap.hidden = true;
    });
  }

  function loadLayout() {
    try {
      var raw = localStorage.getItem(LS_LAYOUT);
      if (!raw) return;
      var o = JSON.parse(raw);
      if (Array.isArray(o.order)) {
        var ord = o.order.filter(function (m) { return MODULES.indexOf(m) >= 0; });
        MODULES.forEach(function (m) { if (ord.indexOf(m) < 0) ord.push(m); });
        state.order = ord;
      }
      // 「显示模块」开关已移除：旧的隐藏设置一律忽略，避免模块无法再显示
      state.hidden = {};
      if (o.collapsed && typeof o.collapsed === "object") state.collapsed = o.collapsed;
      if (o.cols === "1" || o.cols === "2") state.cols = o.cols;
      if (typeof o.view === "string") state.view = o.view;
    } catch (e) {}
  }
  function saveLayout() {
    try {
      localStorage.setItem(LS_LAYOUT, JSON.stringify({
        order: state.order, hidden: state.hidden, collapsed: state.collapsed, cols: state.cols, view: state.view
      }));
    } catch (e) {}
  }
  function resetLayout() {
    state.order = MODULES.slice();
    state.hidden = {};
    state.collapsed = {};
    state.cols = "2";
    saveLayout();
    render();
  }

  // ---------------------------------------------------------------- theme
  function currentTheme() { return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light"; }
  function applyTheme(t, persist) {
    document.documentElement.setAttribute("data-theme", t);
    state.theme = t;
    var btn = $("#theme-toggle");
    if (btn) btn.innerHTML = t === "dark" ? '<span class="th-full">浅色模式</span><span class="th-short" aria-hidden="true">浅色</span>' : '<span class="th-full">深色模式</span><span class="th-short" aria-hidden="true">深色</span>';
    if (persist) { try { localStorage.setItem(LS_THEME, t); } catch (e) {} }
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", t === "dark" ? "#0f172a" : "#ffffff");
  }

  // ---------------------------------------------------------------- data
  // 共享内存 JSON 缓存：同会话内合并并发请求并避免重复下载（如宏观 JSON、universe.json）；失败自动清除以允许重试
  var jsonCache = {};
  function normJsonKey(url) {
    return String(url || "").replace(/^\.\//, "");
  }
  function fetchJson(url, opts) {
    var force = !!(opts && opts.force);
    var key = normJsonKey(url);
    if (!force && jsonCache[key]) return jsonCache[key];
    var fetchUrl = force ? (url + (url.indexOf("?") >= 0 ? "&" : "?") + "_r=" + Date.now()) : url;
    var p = fetch(fetchUrl, { cache: force ? "reload" : "no-cache" }).then(function (r) {
      if (!r.ok) throw new Error(url + " HTTP " + r.status);
      return r.json();
    }).catch(function (err) {
      if (jsonCache[key] === p) delete jsonCache[key];
      throw err;
    });
    jsonCache[key] = p;
    return p;
  }
  function invalidateJsonCache(url) {
    if (!url) { jsonCache = {}; return; }
    delete jsonCache[normJsonKey(url)];
  }

  // ---------------------------------------------------------------- unified watchlist (stockdash.watchlist.v1)
  var wl = { ready: false, order: [], custom: {} };

  var _baseMapCache = { data: null, cfg: null, map: null };
  function defaultTickers() {
    return buildBaseStocks().map(function (s) { return s.ticker; });
  }
  function baseStockMap() {
    if (_baseMapCache.data === state.data && _baseMapCache.cfg === state.config && _baseMapCache.map) {
      return _baseMapCache.map;
    }
    var map = {};
    buildBaseStocks().forEach(function (s) { map[s.ticker] = s; });
    _baseMapCache.data = state.data;
    _baseMapCache.cfg = state.config;
    _baseMapCache.map = map;
    return map;
  }
  function saveWatchlist() {
    var ok = true;
    try {
      localStorage.setItem(LS_WATCHLIST, JSON.stringify({ version: 1, order: wl.order, custom: wl.custom }));
    } catch (e) { ok = false; }
    try {
      var pinsArr = [];
      wl.order.forEach(function (t) { if (wl.custom[t]) pinsArr.push(wl.custom[t]); });
      localStorage.setItem(LS_PINS_LEGACY, JSON.stringify(pinsArr));
    } catch (e) {}
    return ok;
  }
  function initWatchlist() {
    var defs = defaultTickers();
    var baseMap = baseStockMap();
    var loaded = null;
    try {
      var raw = localStorage.getItem(LS_WATCHLIST);
      if (raw) loaded = JSON.parse(raw);
    } catch (e) {}
    if (loaded && Array.isArray(loaded.order) && loaded.order.length) {
      var custom = loaded.custom && typeof loaded.custom === "object" ? loaded.custom : {};
      var order = [];
      var seen = {};
      loaded.order.forEach(function (t) {
        if (typeof t !== "string" || !t || seen[t]) return;
        if (baseMap[t] || (custom[t] && typeof custom[t].symbol === "string")) {
          seen[t] = true;
          order.push(t);
        }
      });
      if (!order.length) order = defs.slice();
      wl.order = order;
      wl.custom = {};
      order.forEach(function (t) { if (!baseMap[t] && custom[t]) wl.custom[t] = custom[t]; });
      wl.ready = true;
      return;
    }
    // 首次迁移：默认 5 只 + 旧版 stockdash.pins.v1
    var order2 = defs.slice();
    var custom2 = {};
    try {
      var leg = JSON.parse(localStorage.getItem(LS_PINS_LEGACY) || "[]");
      if (Array.isArray(leg)) {
        leg.forEach(function (m) {
          if (!m || typeof m.symbol !== "string" || !m.symbol) return;
          if (order2.indexOf(m.symbol) < 0) order2.push(m.symbol);
          if (!baseMap[m.symbol]) custom2[m.symbol] = m;
        });
      }
    } catch (e) {}
    wl.order = order2;
    wl.custom = custom2;
    wl.ready = true;
    saveWatchlist();
  }
  function wlEncode(obj) {
    var json = JSON.stringify(obj);
    var bytes = new TextEncoder().encode(json);
    var bin = "";
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  function wlDecode(str) {
    var s = String(str || "").trim();
    if (!s) throw new Error("请输入配置码");
    if (s.charAt(0) === "{") return JSON.parse(s);
    var bin = atob(s.replace(/\s+/g, ""));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder("utf-8").decode(bytes));
  }

  var watchlistApi = {
    getOrder: function () { return wl.order.slice(); },
    getCustom: function () { return wl.custom; },
    isInWatchlist: function (t) { return wl.order.indexOf(t) >= 0; },
    isDefault: function (t) { return !!baseStockMap()[t]; },
    add: function (metaOrTicker) {
      var baseMap = baseStockMap();
      var sym = typeof metaOrTicker === "string" ? metaOrTicker : (metaOrTicker && metaOrTicker.symbol);
      if (!sym) return false;
      if (wl.order.indexOf(sym) < 0) wl.order.push(sym);
      if (!baseMap[sym] && typeof metaOrTicker === "object") {
        wl.custom[sym] = {
          symbol: metaOrTicker.symbol,
          zh: metaOrTicker.zh || "",
          en: metaOrTicker.en || "",
          ex: metaOrTicker.ex || "",
          market: metaOrTicker.market || (/\.HK$/i.test(sym) ? "HK" : /\.(SS|SZ|BJ)$/i.test(sym) ? "CN" : /\.K[SQ]$/i.test(sym) ? "KR" : "US")
        };
      }
      saveWatchlist();
      return true;
    },
    remove: function (ticker) {
      if (wl.order.length <= 1) return false;
      var idx = wl.order.indexOf(ticker);
      if (idx < 0) return false;
      wl.order.splice(idx, 1);
      delete wl.custom[ticker];
      saveWatchlist();
      if (state.view === ticker) state.view = wl.order[0] || "ALL";
      return true;
    },
    move: function (ticker, dir) {
      var i = wl.order.indexOf(ticker);
      var j = i + dir;
      if (i < 0 || j < 0 || j >= wl.order.length) return false;
      var tmp = wl.order[i]; wl.order[i] = wl.order[j]; wl.order[j] = tmp;
      saveWatchlist();
      return true;
    },
    resetDefaults: function () {
      wl.order = defaultTickers();
      wl.custom = {};
      saveWatchlist();
      if (state.view !== "TODAY" && state.view !== "ALL" && state.view !== "MACRO" && wl.order.indexOf(state.view) < 0) {
        state.view = wl.order[0] || "ALL";
      }
    },
    exportCode: function () {
      var payload = { v: 2, o: wl.order, c: wl.custom };
      if (window.StockPortfolio) {
        var p = window.StockPortfolio.exportData();
        if (p && Object.keys(p).length) payload.p = p;
        var pm = typeof window.StockPortfolio.exportMeta === "function" ? window.StockPortfolio.exportMeta() : null;
        if (pm) payload.pm = pm;
      }
      if (window.StockNotes && typeof window.StockNotes.exportData === "function") {
        var n = window.StockNotes.exportData();
        if (n && Object.keys(n).length) payload.n = n;
      }
      return wlEncode(payload);
    },
    importCode: function (raw) {
      var obj;
      try { obj = wlDecode(raw); } catch (e) { return { ok: false, error: "配置码格式无效，请确认完整复制。" }; }
      var rawOrder = Array.isArray(obj.o) ? obj.o : Array.isArray(obj.order) ? obj.order : null;
      var rawCustom = (obj.c && typeof obj.c === "object") ? obj.c : (obj.custom && typeof obj.custom === "object") ? obj.custom : {};
      if (!rawOrder || !rawOrder.length) return { ok: false, error: "配置中缺少有效的自选股列表。" };
      var baseMap = baseStockMap();
      var nextOrder = [], nextCustom = {}, seen = {};
      var validTickerRe = /^[A-Z0-9][A-Z0-9.\-]{0,11}$/;
      rawOrder.forEach(function (t) {
        if (typeof t !== "string") return;
        var norm = t.trim().toUpperCase();
        if (!norm || !validTickerRe.test(norm) || seen[norm]) return;
        if (baseMap[norm]) {
          seen[norm] = true; nextOrder.push(norm);
        } else {
          var meta = rawCustom[t] || rawCustom[norm];
          if (!meta || typeof meta.symbol !== "string") return;
          var sym = meta.symbol.trim().toUpperCase();
          if (!sym || sym !== norm || !validTickerRe.test(sym)) return;
          seen[norm] = true; nextOrder.push(norm);
          nextCustom[norm] = {
            symbol: sym,
            zh: String(meta.zh || "").slice(0, 40),
            en: String(meta.en || "").slice(0, 80),
            ex: String(meta.ex || "").slice(0, 30),
            market: meta.market || (/\.HK$/i.test(norm) ? "HK" : /\.(SS|SZ|BJ)$/i.test(norm) ? "CN" : /\.K[SQ]$/i.test(norm) ? "KR" : "US")
          };
        }
      });
      if (!nextOrder.length) return { ok: false, error: "未识别到可导入的股票代码。" };
      var prevOrder = wl.order, prevCustom = wl.custom;
      wl.order = nextOrder;
      wl.custom = nextCustom;
      if (!saveWatchlist()) {
        wl.order = prevOrder;
        wl.custom = prevCustom;
        return { ok: false, error: "保存失败：浏览器本地存储不可用或空间已满。" };
      }
      var pfCount = 0;
      if (obj.p && typeof obj.p === "object" && window.StockPortfolio) {
        var pr = window.StockPortfolio.importData(obj.p, "replace_empty");
        if (pr && !pr.ok) return { ok: false, error: pr.error || "持仓数据导入失败。" };
        if (pr && pr.ok) pfCount = pr.count;
      }
      if (obj.pm && typeof obj.pm === "object" && window.StockPortfolio && typeof window.StockPortfolio.importMeta === "function") {
        window.StockPortfolio.importMeta(obj.pm);
      }
      if (obj.n && typeof obj.n === "object" && window.StockNotes && typeof window.StockNotes.importData === "function") {
        window.StockNotes.importData(obj.n, "replace_empty");
      }
      if (state.view !== "TODAY" && state.view !== "ALL" && state.view !== "MACRO" && wl.order.indexOf(state.view) < 0) {
        state.view = wl.order[0] || "ALL";
      }
      return { ok: true, count: nextOrder.length, pfCount: pfCount };
    },
    openModal: function () { openWatchlistModal(); }
  };

  function buildStocks() {
    if (!state.data) return [];
    if (!wl.ready) initWatchlist();
    var baseMap = baseStockMap();
    var out = [];
    var seen = {};
    wl.order.forEach(function (t) {
      if (seen[t]) return;
      if (baseMap[t]) {
        seen[t] = true;
        out.push(baseMap[t]);
      } else if (wl.custom[t] && window.StockDashHooks && window.StockDashHooks.makeDynStock) {
        seen[t] = true;
        var ds = window.StockDashHooks.makeDynStock(wl.custom[t]);
        ds.pinned = true;
        out.push(ds);
      }
    });
    if (window.StockDashHooks && window.StockDashHooks.previewStock) {
      var pv = window.StockDashHooks.previewStock();
      if (pv && !seen[pv.ticker]) {
        pv.preview = true;
        out.push(pv);
      }
    }
    return out;
  }
  function buildBaseStocks() {
    var byTicker = {};
    (state.data.stocks || []).forEach(function (s) { byTicker[s.ticker] = s; });
    var list = (state.config && state.config.watchlist) || [];
    var out = [];
    if (list.length) {
      list.forEach(function (c) {
        var s = byTicker[c.ticker];
        if (!s) {
          s = { ticker: c.ticker, pending: true, weekly: [], quarters: [], news: [], analysis: {}, valuation: {} };
        }
        s = Object.assign({}, s);
        if (c.name) s.name = c.name;
        if (c.currency) s.currency = c.currency;
        s.exchange = c.exchange || "";
        s.note = c.note || "";
        s.tvSymbol = c.tvSymbol || s.tvSymbol || "";
        out.push(s);
      });
    } else {
      out = (state.data.stocks || []).slice();
    }
    return out;
  }
  function findStock(t) {
    for (var i = 0; i < state.stocks.length; i++) if (state.stocks[i].ticker === t) return state.stocks[i];
    return null;
  }

  // ---------------------------------------------------------------- SVG charts
  function niceTicks(min, max, count) {
    if (min === max) { min -= 1; max += 1; }
    var span = max - min;
    var raw = span / count;
    var mag = Math.pow(10, Math.floor(Math.log10(raw)));
    var norm = raw / mag;
    var step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
    var lo = Math.floor(min / step) * step;
    var hi = Math.ceil(max / step) * step;
    var ticks = [];
    for (var v = lo; v <= hi + step * 1e-6; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
    return ticks;
  }

  function parseIsoDateMs(d) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d || ""));
    return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
  }

  function compareChartSvg(series) {
    var W = 760, H = 300, L = 52, R = 16, T = 14, B = 30;
    var all = [];
    var minTs = Infinity, maxTs = -Infinity;
    series.forEach(function (sr) {
      sr.pts.forEach(function (p) {
        all.push(p.v);
        var ts = parseIsoDateMs(p.d);
        if (isFinite(ts)) {
          if (ts < minTs) minTs = ts;
          if (ts > maxTs) maxTs = ts;
        }
      });
    });
    if (!all.length) return '<p class="muted">暂无走势数据</p>';
    var mn = Math.min.apply(null, all.concat([0])), mx = Math.max.apply(null, all.concat([0]));
    var pad = (mx - mn) * 0.06 || 1;
    var ticks = niceTicks(mn - pad, mx + pad, 5);
    var lo = ticks[0], hi = ticks[ticks.length - 1];
    var iw = W - L - R, ih = H - T - B;
    var useTimeAxis = isFinite(minTs) && isFinite(maxTs) && maxTs > minTs;
    var spanTs = useTimeAxis ? (maxTs - minTs) : 1;
    function xIdx(i, len) { return len <= 1 ? L : L + (i / (len - 1)) * iw; }
    function xOf(p, i, len) {
      if (useTimeAxis) {
        var ts = parseIsoDateMs(p && p.d);
        if (isFinite(ts)) return L + ((ts - minTs) / spanTs) * iw;
      }
      return xIdx(i, len);
    }
    function y(v) { return T + (1 - (v - lo) / (hi - lo)) * ih; }
    var grid = cssVar("--border"), txt = cssVar("--text-3");
    var s = '<svg class="chart" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="区间累计涨跌幅对比">';
    ticks.forEach(function (t) {
      var yy = y(t);
      s += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + yy + '" y2="' + yy + '" stroke="' + grid + '"/>';
      s += '<text x="' + (L - 6) + '" y="' + (yy + 4) + '" text-anchor="end" font-size="11" fill="' + txt + '">' + (t > 0 ? "+" : t < 0 ? "−" : "") + Math.abs(t) + "%</text>";
    });
    if (lo < 0 && hi > 0) s += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y(0) + '" y2="' + y(0) + '" stroke="' + cssVar("--border-strong") + '" stroke-dasharray="3 3"/>';
    var ref = series.reduce(function (a, b) { return b.pts.length > a.pts.length ? b : a; }, series[0]);
    var step = Math.max(1, Math.ceil(ref.pts.length / 6));
    ref.pts.forEach(function (p, i) {
      if (i % step === 0 || i === ref.pts.length - 1) {
        if (i !== ref.pts.length - 1 && ref.pts.length - 1 - i < step * 0.6) return;
        s += '<text x="' + xOf(p, i, ref.pts.length).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="11" fill="' + txt + '">' + esc(fmtShortDate(p.d)) + "</text>";
      }
    });
    series.forEach(function (sr, k) {
      if (!sr.pts.length) return;
      var color = cssVar(PALETTE[k % PALETTE.length]);
      var d = sr.pts.map(function (p, i) { return (i ? "L" : "M") + xOf(p, i, sr.pts.length).toFixed(1) + " " + y(p.v).toFixed(1); }).join(" ");
      s += '<path d="' + d + '" fill="none" stroke="' + color + '" stroke-width="2" stroke-linejoin="round"/>';
      var lp = sr.pts[sr.pts.length - 1];
      var lx = xOf(lp, sr.pts.length - 1, sr.pts.length);
      var fp = sr.pts[0];
      s += '<circle cx="' + lx.toFixed(1) + '" cy="' + y(lp.v).toFixed(1) + '" r="3" fill="' + color + '"><title>' + esc(sr.name) + " (" + esc(fp.d) + " → " + esc(lp.d) + "): " + esc(fmtPct(lp.v)) + "</title></circle>";
    });
    s += "</svg>";
    return s;
  }

  function financeChartSvg(stock, mode) {
    var qs = stock.quarters || [];
    if (!qs.length) return '<p class="muted">暂无季度财报数据</p>';
    var W = 640, H = 250, L = 50, R = 46, T = 16, B = 30;
    var iw = W - L - R, ih = H - T - B;
    var grid = cssVar("--border"), txt = cssVar("--text-3");
    var c1 = cssVar("--c1"), c2 = cssVar("--c2");
    var s = '<svg class="chart" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="季度财报图">';
    var bw = Math.min(56, (iw / qs.length) * 0.5);
    function cx(i) { return L + (i + 0.5) * (iw / qs.length); }

    if (mode === "rev") {
      var revs = qs.map(function (q) { return q.revenue || 0; });
      var mx = Math.max.apply(null, revs) * 1.18 || 1;
      var ticks = niceTicks(0, mx, 4);
      var hi = ticks[ticks.length - 1];
      function yB(v) { return T + (1 - v / hi) * ih; }
      ticks.forEach(function (t) {
        s += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + yB(t) + '" y2="' + yB(t) + '" stroke="' + grid + '"/>';
        s += '<text x="' + (L - 6) + '" y="' + (yB(t) + 4) + '" text-anchor="end" font-size="11" fill="' + txt + '">' + t + "</text>";
      });
      var validMargins = qs.filter(function (q) { return isNum(q.margin); }).map(function (q) { return q.margin; });
      var mMin = validMargins.length ? Math.min(0, Math.floor(Math.min.apply(null, validMargins) / 10) * 10 - 10) : 0;
      var mMax = validMargins.length ? Math.max(100, Math.ceil(Math.max.apply(null, validMargins) / 10) * 10 + 10) : 100;
      var mSpan = (mMax - mMin) || 100;
      function yM(v) { return T + (1 - (v - mMin) / mSpan) * ih; }
      var mTicks = niceTicks(mMin, mMax, 4);
      mTicks.filter(function (v) { return v >= mMin && v <= mMax; }).forEach(function (t) {
        s += '<text x="' + (W - R + 6) + '" y="' + (yM(t) + 4) + '" font-size="11" fill="' + txt + '">' + t + "%</text>";
      });
      // [FIX-H5] 原先未校验 isNum(q.revenue) 直接调用 q.revenue.toFixed(1) 与 yB(q.revenue)，任一季度缺失 revenue 会抛出 TypeError
      qs.forEach(function (q, i) {
        if (!isNum(q.revenue)) return;
        var x0 = cx(i) - bw / 2;
        s += '<rect x="' + x0 + '" y="' + yB(q.revenue) + '" width="' + bw + '" height="' + Math.max(0, T + ih - yB(q.revenue)) + '" rx="3" fill="' + c1 + '" opacity="' + (i === qs.length - 1 ? 1 : 0.75) + '"><title>' + esc(q.label) + " 营收 " + q.revenue.toFixed(1) + "</title></rect>";
        s += '<text x="' + cx(i) + '" y="' + (yB(q.revenue) - 5) + '" text-anchor="middle" font-size="11" fill="' + cssVar("--text-2") + '">' + q.revenue.toFixed(1) + "</text>";
      });
      var dParts = [];
      var inSeg = false;
      qs.forEach(function (q, i) {
        if (!isNum(q.margin)) { inSeg = false; return; }
        dParts.push((inSeg ? "L" : "M") + cx(i).toFixed(1) + " " + yM(q.margin).toFixed(1));
        inSeg = true;
      });
      if (dParts.length) s += '<path d="' + dParts.join(" ") + '" fill="none" stroke="' + c2 + '" stroke-width="2"/>';
      qs.forEach(function (q, i) {
        if (!isNum(q.margin)) return;
        s += '<circle cx="' + cx(i) + '" cy="' + yM(q.margin) + '" r="3.5" fill="' + c2 + '"><title>' + esc(q.label) + " " + q.margin.toFixed(1) + "%</title></circle>";
        s += '<text x="' + cx(i) + '" y="' + (yM(q.margin) - 8) + '" text-anchor="middle" font-size="11" fill="' + c2 + '">' + q.margin.toFixed(1) + "%</text>";
      });
    } else {
      var ps = qs.map(function (q) { return isNum(q.profit) ? q.profit : 0; });
      var pmx = Math.max.apply(null, ps.concat([0])), pmn = Math.min.apply(null, ps.concat([0]));
      var span = pmx - pmn || 1;
      var ticks2 = niceTicks(pmn - (pmn < 0 ? span * 0.15 : 0), pmx + span * 0.18, 4);
      var lo2 = ticks2[0], hi2 = ticks2[ticks2.length - 1];
      function yP(v) { return T + (1 - (v - lo2) / (hi2 - lo2)) * ih; }
      ticks2.forEach(function (t) {
        s += '<line x1="' + L + '" x2="' + (W - R + 30) + '" y1="' + yP(t) + '" y2="' + yP(t) + '" stroke="' + grid + '"/>';
        s += '<text x="' + (L - 6) + '" y="' + (yP(t) + 4) + '" text-anchor="end" font-size="11" fill="' + txt + '">' + t + "</text>";
      });
      if (lo2 < 0) s += '<line x1="' + L + '" x2="' + (W - R + 30) + '" y1="' + yP(0) + '" y2="' + yP(0) + '" stroke="' + cssVar("--border-strong") + '"/>';
      qs.forEach(function (q, i) {
        var v = isNum(q.profit) ? q.profit : 0;
        var x0 = cx(i) - bw / 2;
        var top = Math.min(yP(v), yP(0)), hgt = Math.abs(yP(v) - yP(0));
        s += '<rect x="' + x0 + '" y="' + top + '" width="' + bw + '" height="' + hgt + '" rx="3" fill="' + (v < 0 ? cssVar("--c5") : c1) + '" opacity="' + (i === qs.length - 1 ? 1 : 0.78) + '"><title>' + esc(q.label) + " " + esc(q.profitLabel || String(v)) + "</title></rect>";
        var ly = v < 0 ? yP(v) + 14 : yP(v) - 5;
        s += '<text x="' + cx(i) + '" y="' + ly + '" text-anchor="middle" font-size="11" fill="' + cssVar("--text-2") + '">' + esc(q.profitLabel || String(v)) + "</text>";
      });
    }
    qs.forEach(function (q, i) {
      s += '<text x="' + cx(i) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="11" fill="' + txt + '">' + esc(q.label) + "</text>";
    });
    s += "</svg>";
    return s;
  }

  // ---------------------------------------------------------------- render pieces
  function seg(name, value, options) {
    return '<div class="seg" role="group">' + options.map(function (o) {
      return '<button type="button" data-seg="' + name + '" data-val="' + o[0] + '" aria-pressed="' + (o[0] === value) + '">' + esc(o[1]) + "</button>";
    }).join("") + "</div>";
  }
  function stat(label, value, detail, cls) {
    return '<div class="stat"><div class="l">' + esc(label) + '</div><div class="v ' + esc(cls || "") + '">' + esc(value) + "</div>" +
      (detail ? '<div class="d">' + esc(detail) + "</div>" : "") + "</div>";
  }
  function block(title, items) {
    items = items || [];
    return '<div class="block"><h3>' + esc(title) + "</h3><ul>" +
      (items.length ? items.map(function (t) { return "<li>" + esc(t) + "</li>"; }).join("") : '<li class="empty">暂无</li>') +
      "</ul></div>";
  }

  function stockIsActive(s) {
    return state.tab === "stocks" && state.view === s.ticker;
  }

  function renderWatchlist() {
    var el = $("#watchlist");
    if (!el) return;
    el.hidden = state.tab !== "stocks";
    if (el.hidden) { el.innerHTML = ""; return; }
    var html = state.stocks.map(function (s) {
      if (s.dynamic && window.StockDashHooks && window.StockDashHooks.renderDynChip) {
        return window.StockDashHooks.renderDynChip(s);
      }
      var active = stockIsActive(s);
      var lqSnap = (!s.pending && !s.dynamic) ? resolvedStockQuote(s) : null;
      var chipPrice = lqSnap ? lqSnap.price : s.price;
      var chipPct = lqSnap ? lqSnap.dayPct : s.dayPct;
      return '<button type="button" class="chip" data-view="' + esc(s.ticker) + '" aria-pressed="' + active + '">' +
        '<div class="chip-row"><span class="chip-name" title="' + esc(s.name || s.ticker) + '">' + esc(s.name || s.ticker) + '</span><span class="chip-ticker">' + esc(s.ticker) + "</span></div>" +
        '<div class="chip-row"><span class="chip-price">' + (s.pending ? "待更新" : fmtPrice(chipPrice, s.currency)) + '</span><span class="chip-pct ' + pctClass(chipPct) + '">' + (s.pending ? "" : fmtPct(chipPct)) + "</span></div>" +
        "</button>";
    }).join("");
    html += '<button type="button" class="chip chip-manage" data-action="manage-watchlist" aria-label="管理自选股" title="排序、增删或跨设备同步自选股">⚙ 管理自选</button>';
    el.innerHTML = html;
    var cur = el.querySelector('[aria-pressed="true"]');
    if (cur && el.scrollWidth > el.clientWidth) {
      var l = cur.offsetLeft - el.offsetLeft, rr = l + cur.offsetWidth;
      if (l < el.scrollLeft) el.scrollLeft = Math.max(0, l - 8);
      else if (rr > el.scrollLeft + el.clientWidth) el.scrollLeft = rr - el.clientWidth + 8;
    }
  }

  // ---- overview
  var SORT_COLS = [
    { key: "name", label: "股票" }, { key: "price", label: "价格" }, { key: "day", label: "日涨跌" },
    { key: "m1", label: "近 1 月" }, { key: "ytd", label: "年初至今" }, { key: "mcap", label: "市值" },
    { key: "revYoY", label: "最新营收同比" }, { key: "margin", label: "利润率" }, { key: "pe", label: "市盈率 TTM" }
  ];
  function parsePct(t) {
    var s = String(t || "").trim();
    if (!/^[+\-−]?\d/.test(s)) return null;
    var n = parseFloat(s.replace("−", "-").replace("+", ""));
    return isFinite(n) ? n : null;
  }
  function overviewMetricOf(s) {
    if (s.dynamic && window.StockDashHooks && window.StockDashHooks.getDynOverviewData) {
      return window.StockDashHooks.getDynOverviewData(s);
    }
    // [FIX-H5] 原先 (s.quarters || [])[s.quarters.length - 1] 右侧仍直接访问 s.quarters.length，缺失时抛 TypeError
    var qs = Array.isArray(s.quarters) ? s.quarters : [];
    var q = qs.length ? qs[qs.length - 1] : {};
    return {
      dynamic: false,
      loading: false,
      price: s.price,
      currency: s.currency,
      dayPct: s.dayPct,
      m1Pct: s.m1Pct,
      ytdPct: s.ytdPct,
      marketCap: s.marketCap || "—",
      marketCapUsdB: isNum(s.marketCapUsdB) ? s.marketCapUsdB : null,
      revYoY: q.yoy || "—",
      revYoYNum: parsePct(q.yoy),
      margin: isNum(q.margin) ? q.margin : null,
      marginCol: s.marginCol || "",
      peTtm: s.valuation && isNum(s.valuation.peTtm) ? s.valuation.peTtm : null,
      lastCloseDate: s.lastCloseDate || "",
      priceStatus: s.priceStatus || "",
      weekly: s.weekly || []
    };
  }
  // [FIX-B4] 实时报价 vs 静态快照交叉校验：检查币种一致、报价日期不倒退于收盘快照、且无 >5x 极端口径异常
  function validateLiveQuote(q, snap) {
    if (!q || !isNum(q.price) || q.price <= 0) return { ok: false, reason: "报价无效" };
    if (snap) {
      if (q.currency && snap.currency && q.currency !== snap.currency) {
        return { ok: false, reason: "实时报价币种(" + q.currency + ")与快照(" + snap.currency + ")不一致" };
      }
      if (q.time && snap.lastCloseDate) {
        var dm = /(\d{4}-\d{2}-\d{2})/.exec(String(q.time));
        if (dm && dm[1] < String(snap.lastCloseDate)) {
          return { ok: false, reason: "实时报价时间(" + dm[1] + ")早于收盘快照(" + snap.lastCloseDate + ")" };
        }
      }
      if (isNum(snap.price) && snap.price > 0) {
        var ratio = q.price / snap.price;
        if (ratio > 5 || ratio < 0.2) {
          return { ok: false, reason: "实时报价与收盘快照偏差异常" };
        }
      }
    }
    return { ok: true, reason: "" };
  }
  function resolvedStockQuote(s) {
    var LQ = window.StockLiveQuotes;
    var base = {
      price: s.price,
      dayPct: s.dayPct,
      currency: s.currency,
      isLive: false,
      label: s.priceStatus === "intraday" ? "盘中参考价（未收盘）" : "最新收盘价",
      sub: fmtDate(s.lastCloseDate),
      why: ""
    };
    if (!LQ || !s || s.dynamic || s.pending) return base;
    var q = LQ.get(s.ticker);
    if (!q) return base;
    var chk = validateLiveQuote(q, s);
    if (!chk.ok) {
      base.why = chk.reason;
      return base;
    }
    var qLabel = typeof LQ.labelFor === "function" ? LQ.labelFor(s.ticker, q) : "即时报价 · 腾讯证券";
    var qTag = typeof LQ.shortTagFor === "function" ? LQ.shortTagFor(s.ticker, q) : "实时";
    var ext = typeof LQ.getExtended === "function" ? LQ.getExtended(s.ticker) : null;
    return {
      price: q.price,
      dayPct: q.pct,
      currency: s.currency,
      isLive: true,
      label: qLabel,
      shortTag: qTag,
      ext: ext,
      sub: q.time ? ("报价时间 " + q.time) : fmtDate(s.lastCloseDate),
      why: ""
    };
  }
  function fastToggleBtnHtml() {
    var LQ = window.StockLiveQuotes;
    if (!LQ || typeof LQ.isFastMode !== "function") return "";
    var on = LQ.isFastMode();
    var active = typeof LQ.isActiveMarketSession === "function" ? LQ.isActiveMarketSession() : false;
    var label = on
      ? (active ? "⚡ 10秒高频：运行中" : "⚡ 10秒高频：开（休市60秒）")
      : "高频刷新：关（60秒）";
    return '<button type="button" class="lq-fast-btn' + (on ? " on" : "") + '" data-action="toggle-live-fast" aria-pressed="' + on + '" title="切换美股/A股交易时段 10 秒高频自动刷新（休市或切后台自动降频/暂停）">' + esc(label) + "</button>";
  }
  function wsToggleBtnHtml() {
    var LQ = window.StockLiveQuotes;
    if (!LQ || typeof LQ.getWsState !== "function") return "";
    var st = LQ.getWsState();
    var cls = "lq-fast-btn";
    var label = "逐笔直连（<1秒）：配置 Key";
    if (st.configured) {
      if (st.status === "connected") { cls += " on"; label = "逐笔直连：已连接"; }
      else if (st.status === "connecting") { label = "逐笔直连：连接中…"; }
      else if (st.status === "error") { cls += " err"; label = "逐笔直连：异常（已降级）"; }
      else { label = "逐笔直连：待机"; }
    }
    var tip = st.error ? ("Finnhub WebSocket 异常：" + st.error) : "配置个人 Finnhub 免费 API Key，开启美股 <1 秒逐笔实时推送（仅存本机浏览器）";
    return '<button type="button" class="' + cls + '" data-action="open-finnhub-modal" aria-haspopup="dialog" title="' + esc(tip) + '">' + esc(label) + "</button>";
  }
  function extLineHtml(ext, cur, showVol) {
    if (!ext || !isNum(ext.price)) return "";
    var badgeCls = ext.type === "POST_MKT" ? "lq-ext-badge lq-ext-post" : "lq-ext-badge lq-ext-pre";
    var meta = [];
    if (ext.time) meta.push(ext.time);
    if (showVol && ext.volume) meta.push("量 " + ext.volume);
    meta.push(ext.source || "CNBC");
    return '<div class="lq-ext"><span class="' + badgeCls + '">' + esc(ext.label || "盘前") + "</span>" +
      '<span class="lq-ext-px">' + esc(fmtPrice(ext.price, cur || "USD")) + "</span>" +
      (isNum(ext.pct) ? '<span class="lq-ext-pct ' + esc(pctClass(ext.pct)) + '">' + esc(fmtPct(ext.pct)) + "</span>" : "") +
      '<span class="lq-ext-meta">' + esc(meta.join(" · ")) + "</span></div>";
  }
  // 即时报价覆盖：仅覆盖价格与日涨跌；其余列仍为快照
  function withLiveQuote(s, m) {
    var LQ = window.StockLiveQuotes;
    if (!LQ || !s) return m;
    var q = LQ.get(s.ticker);
    var d = LQ.describe(s.ticker, s.dynamic ? null : s);
    m = Object.assign({}, m);
    m.extended = typeof LQ.getExtended === "function" ? LQ.getExtended(s.ticker) : null;
    var chk = q ? validateLiveQuote(q, s.dynamic ? null : m) : { ok: false, reason: "" };
    if (q && chk.ok) {
      m.price = q.price;
      m.dayPct = q.pct; // 接口未返回涨跌幅时显示 —，不用快照涨跌混用
      m.quoteKind = "live";
      m.quoteLabel = d.label;
      m.quoteTime = q.time;
    } else if (m.dynamic && isNum(m.price)) {
      // 搜索加入的自选：search.js 已单独拉取腾讯行情
      m.quoteKind = "live";
      m.quoteLabel = typeof LQ.labelFor === "function" ? LQ.labelFor(s.ticker) : "即时报价 · 腾讯证券";
      m.quoteTime = "";
    } else {
      m.quoteKind = (q && !chk.ok) ? "snapshot" : d.kind;
      m.quoteLabel = (q && !chk.ok) ? ("收盘快照 · Yahoo Finance") : d.label;
      m.quoteTime = d.time || m.lastCloseDate || "";
      m.quoteWhy = (q && !chk.ok) ? chk.reason : (d.why || "");
      m.quotePending = (q && !chk.ok) ? false : !!d.pending;
    }
    return m;
  }
  function quoteSubHtml(m) {
    if (!m.quoteKind) return "";
    var cls = m.quoteKind === "live" ? "lq-tag lq-live" : "lq-tag lq-snap";
    var t = "";
    if (m.quoteTime) {
      t = m.quoteKind === "live" ? '<span class="lq-time">报价时间 ' + esc(m.quoteTime) + "</span>"
        : '<span class="lq-time">' + esc(fmtDate(m.quoteTime)) + " 收盘</span>";
    }
    var why = m.quoteKind !== "live" && m.quoteWhy ? '<span class="lq-why">' + esc(m.quoteWhy) + "，沿用快照</span>" : (m.quotePending ? '<span class="lq-why">即时报价获取中…</span>' : "");
    var extHtml = m.extended ? extLineHtml(m.extended, m.currency, false) : "";
    return '<div class="lq-sub"><span class="' + cls + '">' + esc(m.quoteLabel) + "</span>" + t + why + extHtml + "</div>";
  }
  function liveStatusHtml(activeRows) {
    var LQ = window.StockLiveQuotes;
    if (!LQ) return "";
    var st = LQ.statusOf(activeRows.map(function (x) { return x.ticker; }));
    var txt;
    if (st.pending.length && !st.live.length) txt = "正在获取实时行情，当前先显示收盘快照（Yahoo Finance）…";
    else if (!st.live.length) txt = (st.error ? "行情获取失败（" + esc(st.error) + "）" : "未取得实时报价") + "，当前全部显示收盘快照（Yahoo Finance）。";
    else {
      txt = "实时行情 " + st.live.length + " 只（美股优先 Finnhub 逐笔/CNBC 实时源、腾讯兜底；A股腾讯实时；港股约延迟15分钟）";
      if (st.snap.length) txt += "；" + st.snap.length + " 只沿用收盘快照（Yahoo Finance）：" + esc(st.snap.join("、"));
      if (st.pending.length) txt += "；" + st.pending.length + " 只报价获取中";
      txt += "。";
    }
    return '<div class="lq-status" id="lq-status" role="status"><span>' + txt + "</span>" + fastToggleBtnHtml() + wsToggleBtnHtml() + "</div>";
  }

  function sortVal(s, key) {
    var m = withLiveQuote(s, overviewMetricOf(s));
    switch (key) {
      case "name": return s.name || s.ticker;
      case "price": return isNum(m.price) ? m.price : null;
      case "day": return isNum(m.dayPct) ? m.dayPct : null;
      case "m1": return isNum(m.m1Pct) ? m.m1Pct : null;
      case "ytd": return isNum(m.ytdPct) ? m.ytdPct : null;
      case "mcap": return isNum(m.marketCapUsdB) ? m.marketCapUsdB : null;
      case "revYoY": return m.revYoYNum;
      case "margin": return m.margin;
      case "pe": return isNum(m.peTtm) ? m.peTtm : null;
    }
    return null;
  }

  function overviewTableCardInnerHtml(activeRows) {
    var rows = activeRows.slice();
    if (state.sortKey) {
      var k = state.sortKey, dir = state.sortDir;
      rows.sort(function (a, b) {
        var va = sortVal(a, k), vb = sortVal(b, k);
        if (va === null || va === undefined) return 1;
        if (vb === null || vb === undefined) return -1;
        if (typeof va === "string") return va.localeCompare(vb, "zh-Hans") * dir;
        return (va - vb) * dir;
      });
    }
    var h = '<div class="ov-scroll-hint" aria-hidden="true">← 左右滑动查看更多指标，股票名列固定 →</div><div class="table-wrap ov-table-wrap"><table class="ov-table"><thead><tr>' + SORT_COLS.map(function (c) {
      var activeSort = state.sortKey === c.key;
      var arrow = activeSort ? (state.sortDir === 1 ? " ▲" : " ▼") : "";
      var ariaSort = activeSort ? (state.sortDir === 1 ? "ascending" : "descending") : "none";
      return '<th class="sortable" data-sort="' + c.key + '" aria-sort="' + ariaSort + '" title="点击排序"><button type="button" class="ov-sort-btn" data-sort="' + c.key + '">' + esc(c.label) + arrow + "</button></th>";
    }).join("") + "</tr></thead><tbody>";
    rows.forEach(function (s) {
      var m = withLiveQuote(s, overviewMetricOf(s));
      var priceCell = m.loading && !isNum(m.price) ? '<span class="muted">加载中…</span>' : fmtPrice(m.price, m.currency);
      var subDate = window.StockLiveQuotes ? quoteSubHtml(m) : (m.lastCloseDate ? '<div class="muted small">' + esc(fmtDate(m.lastCloseDate)) + (m.priceStatus === "intraday" ? " 盘中" : m.dynamic ? " 腾讯行情" : " 收盘") + "</div>" : "");
      h += '<tr class="clickable" data-view="' + esc(s.ticker) + '">' +
        '<td><button type="button" class="ov-stock-btn" data-view="' + esc(s.ticker) + '">' + esc(s.name || s.ticker) + '</button> <span class="muted small">' + esc(s.ticker) + (m.dynamic ? ' · 自选' : "") + "</span></td>" +
        "<td>" + priceCell + subDate + "</td>" +
        '<td class="' + pctClass(m.dayPct) + '">' + fmtPct(m.dayPct) + "</td>" +
        '<td class="' + pctClass(m.m1Pct) + '">' + fmtPct(m.m1Pct) + "</td>" +
        '<td class="' + pctClass(m.ytdPct) + '">' + fmtPct(m.ytdPct) + "</td>" +
        "<td>" + esc(m.marketCap || "—") + "</td>" +
        "<td>" + esc(m.revYoY || "—") + "</td>" +
        "<td>" + (isNum(m.margin) ? m.margin.toFixed(1) + "% <span class=\"muted small\">" + esc(m.marginCol) + "</span>" : "—") + "</td>" +
        "<td>" + (isNum(m.peTtm) ? m.peTtm.toFixed(2) : (m.dynamic ? "—" : "不适用")) + "</td></tr>";
    });
    h += "</tbody></table></div>";
    var fxObj = state.data.fxRates || {};
    var fxParts = [];
    if (isNum(fxObj.USDKRW)) fxParts.push("韩元 " + fxObj.USDKRW);
    if (isNum(fxObj.USDHKD)) fxParts.push("港元 " + fxObj.USDHKD);
    if (isNum(fxObj.USDCNY)) fxParts.push("人民币 " + fxObj.USDCNY);
    h += '<p class="note" style="margin:10px 0 0">点击表头排序，再点一次切换升降序；点击股票行进入该股票。搜索加入的自选股实时拉取腾讯证券行情与 K 线，未提供财报增速/利润率字段时显示 —。市值排序按美元口径' + (fxParts.length ? "（按美元兑 " + fxParts.join(" / ") + " 折算）" : "") + "。</p>";
    return h;
  }

  function overviewCompareCardInnerHtml(activeRows) {
    var series = activeRows.map(function (s) {
      var m = overviewMetricOf(s);
      var pts = sliceRange(m.weekly || [], state.cmpRange);
      if (!pts.length) return { name: s.name || s.ticker, pts: [], loading: !!m.loading };
      // [FIX-H5] 原先未校验 base > 0，若起点收盘价为 0/无效值会产生 Infinity/NaN 污染整张对比折线图
      var base = pts[0].c;
      if (!isNum(base) || base <= 0) return { name: s.name || s.ticker, pts: [], loading: !!m.loading };
      return {
        name: s.name || s.ticker,
        pts: pts.filter(function (p) { return isNum(p.c); }).map(function (p) { return { d: p.d, v: (p.c / base - 1) * 100 }; })
      };
    });
    var earliestTs = Infinity;
    series.forEach(function (sr) {
      if (sr.pts.length) {
        var ts = parseIsoDateMs(sr.pts[0].d);
        if (isFinite(ts) && ts < earliestTs) earliestTs = ts;
      }
    });
    var h = '<div class="controls" style="margin-bottom:8px"><span class="secondary">区间累计涨跌幅</span>' +
      seg("cmpRange", state.cmpRange, [["3M", "3 个月"], ["6M", "6 个月"], ["1Y", "1 年"]]) + "</div>";
    h += '<div class="legend" style="margin-bottom:6px">' + series.map(function (sr, k) {
      var last = sr.pts.length ? sr.pts[sr.pts.length - 1].v : null;
      var lateNote = "";
      if (sr.pts.length && isFinite(earliestTs)) {
        var stTs = parseIsoDateMs(sr.pts[0].d);
        if (isFinite(stTs) && stTs - earliestTs > 21 * 86400000) {
          lateNote = ' <span class="muted small">自 ' + esc(fmtShortDate(sr.pts[0].d)) + "</span>";
        }
      }
      return '<span><i class="swatch line" style="background:var(' + PALETTE[k % PALETTE.length] + ')"></i>' + esc(sr.name) + lateNote + ' <b class="' + pctClass(last) + '" style="font-weight:600">' + fmtPct(last) + "</b></span>";
    }).join("") + "</div>";
    h += compareChartSvg(series);
    h += '<p class="note">按实际日期对齐；各股以各自区间首个可用周收盘价为 0%，不同货币计价仅比较涨跌幅。</p>';
    return h;
  }

  function patchOverviewTable(focusSortKey) {
    if (!state.data || state.tab !== "overview") return false;
    var card = $("#ov-table-card");
    if (!card) return false;
    var wrap = $(".ov-table-wrap", card);
    var prevScroll = wrap ? wrap.scrollLeft : 0;
    var activeRows = state.stocks.filter(function (s) { return !s.preview; });
    card.innerHTML = overviewTableCardInnerHtml(activeRows);
    var newWrap = $(".ov-table-wrap", card);
    if (newWrap && prevScroll) newWrap.scrollLeft = prevScroll;
    if (focusSortKey) {
      var btns = card.querySelectorAll ? card.querySelectorAll(".ov-sort-btn") : [];
      for (var i = 0; i < btns.length; i++) {
        if (btns[i].getAttribute("data-sort") === focusSortKey) {
          try { btns[i].focus({ preventScroll: true }); } catch (e) {}
          break;
        }
      }
    }
    return true;
  }

  function patchOverviewCompare(focusRangeVal) {
    if (!state.data || state.tab !== "overview") return false;
    var card = $("#ov-cmp-card");
    if (!card) return false;
    var activeRows = state.stocks.filter(function (s) { return !s.preview; });
    card.innerHTML = overviewCompareCardInnerHtml(activeRows);
    if (focusRangeVal) {
      var btns = card.querySelectorAll ? card.querySelectorAll('button[data-seg="cmpRange"]') : [];
      for (var i = 0; i < btns.length; i++) {
        if (btns[i].getAttribute("data-val") === focusRangeVal) {
          try { btns[i].focus({ preventScroll: true }); } catch (e) {}
          break;
        }
      }
    }
    return true;
  }

  function refreshOverviewDom(includeCompare) {
    if (!state.data || state.tab !== "overview") return false;
    var card = $("#ov-table-card");
    if (!card) return false;
    var activeRows = state.stocks.filter(function (s) { return !s.preview; });
    var lsBox = $("#ov-live-status");
    if (lsBox) lsBox.innerHTML = liveStatusHtml(activeRows);
    var pfBox = $("#ov-pf-wrap");
    if (pfBox && window.StockPortfolio && window.StockPortfolio.renderOverviewPanel) {
      pfBox.innerHTML = window.StockPortfolio.renderOverviewPanel();
    }
    patchOverviewTable();
    if (includeCompare) patchOverviewCompare();
    renderWatchlist();
    return true;
  }

  function renderOverview() {
    var activeRows = state.stocks.filter(function (s) { return !s.preview; });
    var dynRows = activeRows.filter(function (s) { return s.dynamic; });
    if (dynRows.length && window.StockDashHooks && window.StockDashHooks.ensureOverviewData) {
      window.StockDashHooks.ensureOverviewData(dynRows);
    }
    if (window.StockPortfolio && window.StockPortfolio.heldNeedingQuotes && window.StockDashHooks && window.StockDashHooks.ensureHeldQuotes) {
      window.StockDashHooks.ensureHeldQuotes(window.StockPortfolio.heldNeedingQuotes());
    }
    // 打开总览时请求腾讯即时报价（自选 + 持仓）；失败的标的沿用收盘快照
    var heldTickers = window.StockPortfolio && window.StockPortfolio.getAll ? Object.keys(window.StockPortfolio.getAll()) : [];
    if (window.StockLiveQuotes) {
      window.StockLiveQuotes.ensure(activeRows.map(function (x) { return x.ticker; }).concat(heldTickers));
    }
    var h = '<div class="section-head"><h2 class="stock-title">总览对比 <span class="n">当前自选共 ' + activeRows.length + ' 只 · 各市场最新行情</span></h2>' +
      '<div class="toolbar spacer">' +
        (window.StockNotes && typeof window.StockNotes.renderHubBtn === "function" ? window.StockNotes.renderHubBtn() : "") +
        (window.StockCompare ? window.StockCompare.renderOverviewBtn() : "") +
        '<button type="button" class="btn" data-action="manage-watchlist">⚙ 管理自选</button></div></div>' +
      (state.data.stale ? '<div class="stale-banner">数据截至 ' + esc(state.data.dataAsOf || state.data.asOfClose || "—") + '，本次自动更新部分失败（' + esc(state.data.lastError || "") + '），受影响标的当前展示为历史缓存。</div>' : "") +
      '<div id="tv-tape-wrap" class="tv-tape-wrap"><div class="muted small" style="margin-bottom:4px">实时报价 · TradingView</div><div id="tv-tape" class="tradingview-widget-container tv-tape"></div></div>';
    h += '<div id="ov-live-status">' + liveStatusHtml(activeRows) + "</div>";
    h += '<div id="ov-pf-wrap">' + (window.StockPortfolio && window.StockPortfolio.renderOverviewPanel ? window.StockPortfolio.renderOverviewPanel() : "") + "</div>";
    h += '<div id="ov-table-card" class="card">' + overviewTableCardInnerHtml(activeRows) + "</div>";
    h += '<div id="ov-cmp-card" class="card" style="margin-top:16px">' + overviewCompareCardInnerHtml(activeRows) + "</div>";
    return h;
  }

  // ---- modules
  function modulePrice(s) {
    var unsupported = tvUnsupported(s);
    var tv = state.priceMode === "tv" && !unsupported;
    var h = "";
    if (!unsupported) {
      h += '<div class="controls price-mode">' + seg("priceMode", tv ? "tv" : "kline", [["kline", "交互 K 线"], ["tv", "TradingView"]]) +
        '<span class="muted small">' + (tv ? "TradingView K 线（" + esc(tvSymbolOf(s)) + "），已隐藏图内图例" : "原生交互 K 线：读数栏位于图表上方，不遮挡 K 线；拖动可逐根查看") + "</span>" +
        '<span data-live-fast-slot="1">' + fastToggleBtnHtml() + wsToggleBtnHtml() + "</span></div>";
    }
    var sq = resolvedStockQuote(s);
    var extCard = sq.ext && isNum(sq.ext.price)
      ? '<div class="stat" data-live-stat="ext"><div class="l">美股' + esc(sq.ext.label || "盘前") + '（' + esc(sq.ext.source || "CNBC") + '）</div><div class="v">' + esc(fmtPrice(sq.ext.price, s.currency || "USD")) + '</div><div class="d"><span class="' + esc(pctClass(sq.ext.pct)) + '">' + esc(fmtPct(sq.ext.pct)) + "</span>" + (sq.ext.time ? " · " + esc(sq.ext.time) : "") + (sq.ext.volume ? " · 量 " + esc(sq.ext.volume) : "") + "</div></div>"
      : '<div class="stat" data-live-stat="ext" hidden></div>';
    h += '<div class="stats" data-stock-price-stats="1">' +
      '<div class="stat" data-live-stat="price"><div class="l">' + esc(sq.label) + '</div><div class="v">' + esc(fmtPrice(sq.price, s.currency)) + '</div>' + (sq.sub ? '<div class="d">' + esc(sq.sub) + "</div>" : "") + "</div>" +
      '<div class="stat" data-live-stat="dayPct"><div class="l">当日涨跌</div><div class="v ' + esc(pctClass(sq.dayPct)) + '">' + esc(fmtPct(sq.dayPct)) + '</div>' + (sq.isLive ? '<div class="d">' + esc(sq.shortTag || "实时") + "</div>" : (sq.why ? '<div class="d">' + esc(sq.why) + "，沿用快照</div>" : "")) + "</div>" +
      extCard +
      stat("年初至今", fmtPct(s.ytdPct), "", pctClass(s.ytdPct)) +
      stat("近 1 个月", fmtPct(s.m1Pct), "", pctClass(s.m1Pct)) +
      stat("52 周最高", fmtPrice(s.hi52, s.currency), fmtDate(s.hi52Date)) +
      stat("52 周最低", fmtPrice(s.lo52, s.currency), fmtDate(s.lo52Date)) +
      stat("市值", s.marketCap || "—") +
      "</div>";
    if (tv) {
      h += '<div id="tv-chart" class="tradingview-widget-container tv-chart" aria-label="TradingView 实时行情图"></div>';
      h += '<div id="tv-fallback" class="tv-fallback" hidden>TradingView 组件加载失败（可能是网络无法访问 TradingView）。可切换到「交互 K 线」查看本地绘制的 K 线。</div>';
      h += '<p class="note">实时行情与 K 线由 TradingView 提供，在图表内可切换分钟 / 小时 / 日 / 周等周期；行情可能存在延迟，以交易所实际成交为准。上方指标为每日更新的收盘数据。</p>';
      return { html: h, hover: null, tv: true };
    }
    h += '<div id="kx-host" class="kx-host"></div>';
    if (unsupported) {
      var sym = tvSymbolOf(s);
      h += '<p class="note">TradingView 免费嵌入组件不提供 ' + esc(sym.split(":")[0]) + ' 交易所的行情，这里使用每日更新的本地日 K 数据绘制。' +
        '<a href="https://www.tradingview.com/chart/?symbol=' + encodeURIComponent(sym) + '" target="_blank" rel="noopener noreferrer">在 TradingView 网站查看 ' + esc(sym) + "</a></p>";
    }
    return { html: h, hover: null, tv: false, kline: true };
  }

  var earningsArchiveCache = null;

  function parseYmdDay(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || "").trim());
    if (!m) return NaN;
    return Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86400000);
  }

  function extractEarningsEvents(s, archiveData) {
    var tk = String((s && (s.ticker || s.symbol)) || "").trim().toUpperCase();
    var arc = archiveData || earningsArchiveCache;
    var out = [];
    // 1. 优先使用 data/earnings_archive.json，按财季 period 去重并优先取实际发布日（8-K / 新闻稿 > 10-Q/10-K）
    if (arc && Array.isArray(arc.companies) && tk) {
      var comp = null;
      for (var i = 0; i < arc.companies.length; i++) {
        if (String(arc.companies[i].symbol || "").toUpperCase() === tk) { comp = arc.companies[i]; break; }
      }
      if (comp && Array.isArray(comp.reports)) {
        var byPeriod = {};
        comp.reports.forEach(function (rep) {
          var fd = String(rep && rep.filingDate || "").trim().slice(0, 10);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(fd)) return;
          var per = String(rep.period || fd).trim();
          var fm = String(rep.form || "").trim();
          var prio = (fm === "8-K" || /新闻稿/.test(fm)) ? 2 : 1;
          var cur = byPeriod[per];
          if (!cur || prio > cur.prio || (prio === cur.prio && fd < cur.ev.date)) {
            byPeriod[per] = {
              prio: prio,
              ev: { date: fd, label: String(rep.period || "").trim(), form: fm, title: String(rep.headlineZh || "").trim() }
            };
          }
        });
        Object.keys(byPeriod).forEach(function (p) { out.push(byPeriod[p].ev); });
      }
    }
    // 2. 补充 stocks.json 中 secFilings.filings（8-K Item 2.02 业绩公告与 10-Q/10-K/20-F）
    if (s && s.secFilings && Array.isArray(s.secFilings.filings)) {
      var secList = [];
      s.secFilings.filings.forEach(function (row) {
        if (!Array.isArray(row) || row.length < 2) return;
        var fm = String(row[0] || "").trim().toUpperCase();
        var fd = String(row[1] || "").trim().slice(0, 10);
        var items = String(row[5] || "");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(fd)) return;
        var isEarn8k = fm === "8-K" && /(^|,)2\.02(,|$)/.test(items.replace(/\s+/g, ""));
        var isPeriodic = fm === "10-Q" || fm === "10-K" || fm === "20-F" || fm === "40-F";
        if (!isEarn8k && !isPeriodic) return;
        secList.push({
          date: fd,
          label: isEarn8k ? "业绩公告" : (fm === "10-K" || fm === "20-F" || fm === "40-F" ? "年报" : "季报"),
          form: fm,
          title: "",
          is8k: isEarn8k
        });
      });
      // 若已有同季 8-K 业绩日或档案日，过滤紧随其后 10 天内的 10-Q/10-K 避免重复打点
      var anchorDays = out.map(function (e) { return parseYmdDay(e.date); }).concat(
        secList.filter(function (x) { return x.is8k; }).map(function (x) { return parseYmdDay(x.date); })
      );
      secList.forEach(function (item) {
        var d = parseYmdDay(item.date);
        var dup = out.some(function (e) { return Math.abs(parseYmdDay(e.date) - d) <= 3; });
        if (dup) return;
        if (!item.is8k && anchorDays.some(function (ad) { return d >= ad && d - ad <= 10; })) return;
        out.push({ date: item.date, label: item.label, form: item.form, title: "" });
      });
    }
    // 3. 若有最新 reportDate 且尚未被覆盖（例如无 SEC 公告的韩股），补充该日期
    if (s && s.reportDate && /^\d{4}-\d{2}-\d{2}$/.test(String(s.reportDate).trim().slice(0, 10))) {
      var rd = String(s.reportDate).trim().slice(0, 10);
      var rdDay = parseYmdDay(rd);
      if (!out.some(function (e) { return Math.abs(parseYmdDay(e.date) - rdDay) <= 3; })) {
        out.push({ date: rd, label: String(s.latestQuarter || "最新财报"), form: "", title: "" });
      }
    }
    return out;
  }

  function enrichKlineEvents(host, s) {
    if (!host || !s || !window.StockKline || typeof window.StockKline.setEvents !== "function") return;
    if (earningsArchiveCache) {
      window.StockKline.setEvents(host, extractEarningsEvents(s, earningsArchiveCache));
      return;
    }
    fetchJson("data/earnings_archive.json").then(function (arc) {
      if (arc && typeof arc === "object") earningsArchiveCache = arc;
      if (host.isConnected && window.StockKline && typeof window.StockKline.setEvents === "function") {
        window.StockKline.setEvents(host, extractEarningsEvents(s, earningsArchiveCache));
      }
    }).catch(function () {});
  }

  function klineSourceFor(s) {
    var t = String(s.ticker || "").toUpperCase();
    var kr = /\.K[SQ]$/.test(t);
    var cn = /\.(SS|SZ|BJ)$/.test(t);
    var hk = /\.HK$/.test(t);
    var ex = cn
      ? (/\.SS$/.test(t) ? "SSE" : /\.BJ$/.test(t) ? "BSE" : "SZSE")
      : (s.exchange && /NYSE Arca|AMEX|NYSE American/i.test(s.exchange) ? "AMEX" : s.exchange && /^NYSE/.test(s.exchange) ? "NYSE" : "NASDAQ");
    return {
      market: kr ? "KR" : hk ? "HK" : cn ? "CN" : "US",
      symbol: t,
      ex: ex,
      currency: s.currency || (cn ? "CNY" : hk ? "HKD" : kr ? "KRW" : "USD"),
      name: s.name || t,
      local: { daily: s.ohlcv || [], weekly: s.weekly || [] },
      events: extractEarningsEvents(s, earningsArchiveCache),
      tvUrl: "https://www.tradingview.com/chart/?symbol=" + encodeURIComponent(tvSymbolOf(s))
    };
  }

  function moduleFinancials(s) {
    var qs = s.quarters || [];
    var isKr = s.currency === "KRW";
    var h = '<div class="secondary small">最新财报：' + esc(s.latestQuarter || "—") + (s.reportDate ? "，发布于 " + esc(s.reportDate) : "") + "</div>";
    h += '<div class="controls">' + seg("finMode", state.finMode, [["rev", "营收 + 利润率"], ["profit", s.profitCol || "净利润"]]) + "</div>";
    h += financeChartSvg(s, state.finMode);
    h += '<div class="legend"><span><i class="swatch" style="background:var(--c1)"></i>' + (state.finMode === "rev" ? "营收" : esc(s.profitCol || "净利润")) + "（" + esc(s.unit || "") + "）</span>" +
      (state.finMode === "rev" ? '<span><i class="swatch line" style="background:var(--c2)"></i>' + esc(s.marginCol || "利润率") + "</span>" : '<span><i class="swatch" style="background:var(--c5)"></i>亏损</span>') + "</div>";
    if (qs.length) {
      var epsHead = isKr ? "净利润" : "每股收益";
      h += '<div class="table-wrap"><table><thead><tr><th>季度</th><th>营收</th><th>同比</th><th>' + esc(s.profitCol || "净利润") + "</th><th>" + epsHead + "</th><th>" + esc(s.marginCol || "利润率") + "</th></tr></thead><tbody>";
      qs.forEach(function (q, i) {
        h += '<tr class="' + (i === qs.length - 1 ? "latest" : "") + '"><td>' + esc(q.label) + (q.end ? '<div class="muted small">' + esc(q.end) + "</div>" : "") + "</td><td>" + (isNum(q.revenue) ? q.revenue.toFixed(isKr ? 2 : 1) : "—") + "</td><td>" + esc(q.yoy || "—") +
          "</td><td>" + esc(q.profitLabel || "—") + "</td><td>" + esc(q.eps || "—") + "</td><td>" + (isNum(q.margin) ? q.margin.toFixed(1) + "%" : "—") + "</td></tr>";
      });
      h += "</tbody></table></div>";
    }
    h += '<p class="note">营收单位：' + esc(s.unit || "") + "；金额均为 GAAP（韩股为 K-IFRS）口径。" + (isKr ? "季度数据来源：SK hynix Newsroom。" : "财季截止日已对齐 SEC EDGAR 官方 XBRL 报告期。") + "</p>";
    return h;
  }

  function moduleAnalysis(s) {
    if (window.StockDashHooks && window.StockDashHooks.analysisHtml) {
      var eh = window.StockDashHooks.analysisHtml(s);
      if (eh) return eh;
    }
    return '<p class="muted">正在加载官方财报档案（SEC EDGAR / 公司官方业绩新闻稿）…</p>';
  }

  var ZH_CUR_MAP = { "美元": "USD", "韩元": "KRW", "港元": "HKD", "人民币": "CNY", "欧元": "EUR", "日元": "JPY", "英镑": "GBP" };
  function parseZhMoney(raw, expectedCurrency) {
    if (typeof raw === "number") return isFinite(raw) ? raw : null;
    if (!raw) return null;
    var str = String(raw).trim();
    if (!str || str === "—") return null;
    var isNetDebt = /净负债/.test(str);
    var m = /([+\-−–]?)\s*([\d,]+(?:\.\d+)?)\s*(万亿|亿|万)?\s*(美元|韩元|港元|人民币|欧元|日元|英镑)?/.exec(str);
    if (!m) return null;
    var detectedCur = m[4] ? ZH_CUR_MAP[m[4]] : null;
    if (expectedCurrency && detectedCur && detectedCur !== String(expectedCurrency).toUpperCase()) return null;
    var base = parseFloat(m[2].replace(/,/g, ""));
    if (!isFinite(base)) return null;
    var mult = m[3] === "万亿" ? 1e12 : m[3] === "亿" ? 1e8 : m[3] === "万" ? 1e4 : 1;
    var neg = m[1] === "-" || m[1] === "−" || m[1] === "–" || isNetDebt;
    return (neg ? -1 : 1) * base * mult;
  }

  function computeValuationInsights(s) {
    var v = (s && s.valuation) || {};
    var cur = String((s && s.currency) || "USD").toUpperCase();
    var live = s ? withLiveQuote(s, overviewMetricOf(s)) : null;
    var curPrice = live && isNum(live.price) && live.price > 0 ? live.price : (s && isNum(s.price) && s.price > 0 ? s.price : null);

    var range52 = null;
    if (s && isNum(s.lo52) && isNum(s.hi52) && s.lo52 > 0 && s.hi52 > s.lo52 && curPrice !== null) {
      var rawPos = ((curPrice - s.lo52) / (s.hi52 - s.lo52)) * 100;
      range52 = {
        lo: s.lo52,
        hi: s.hi52,
        cur: curPrice,
        posPct: Math.max(0, Math.min(100, rawPos)),
        fromHiPct: ((curPrice - s.hi52) / s.hi52) * 100,
        fromLoPct: ((curPrice - s.lo52) / s.lo52) * 100
      };
    }

    var targetVal = parseZhMoney(v.target, cur);
    var target = null;
    if (targetVal !== null && targetVal > 0 && curPrice !== null) {
      var tPos = range52 ? ((targetVal - range52.lo) / (range52.hi - range52.lo)) * 100 : null;
      target = {
        value: targetVal,
        upsidePct: ((targetVal - curPrice) / curPrice) * 100,
        posPct: tPos !== null && tPos >= 0 && tPos <= 100 ? tPos : null
      };
    }

    var pe = null;
    if (isNum(v.peTtm) && v.peTtm > 0 && isNum(v.peFwd) && v.peFwd > 0) {
      pe = {
        peTtm: v.peTtm,
        peFwd: v.peFwd,
        deltaPct: ((v.peFwd - v.peTtm) / v.peTtm) * 100,
        impliedGrowthPct: ((v.peTtm / v.peFwd) - 1) * 100
      };
    }

    var mcapVal = parseZhMoney(s && s.marketCap, cur);
    var fcfVal = parseZhMoney(v.fcfTtm, cur);
    var ocfVal = parseZhMoney(v.ocfTtm, cur);
    var cashVal = parseZhMoney(v.cash, cur);
    var debtVal = parseZhMoney(v.debt, cur);
    var netCashVal = parseZhMoney(v.netCash, cur);

    return {
      curPrice: curPrice,
      range52: range52,
      target: target,
      pe: pe,
      fcfYieldPct: (mcapVal !== null && mcapVal > 0 && fcfVal !== null) ? (fcfVal / mcapVal) * 100 : null,
      ocfYieldPct: (mcapVal !== null && mcapVal > 0 && ocfVal !== null) ? (ocfVal / mcapVal) * 100 : null,
      netCashPct: (mcapVal !== null && mcapVal > 0 && netCashVal !== null) ? (netCashVal / mcapVal) * 100 : null,
      cashDebtRatio: (cashVal !== null && cashVal >= 0 && debtVal !== null && debtVal > 0) ? (cashVal / debtVal) : null
    };
  }

  function moduleValuation(s) {
    var v = s.valuation || {};
    var ins = computeValuationInsights(s);
    var h = "";

    if (ins.range52) {
      var r = ins.range52;
      var hiBadge = "距高点 " + fmtPct(r.fromHiPct);
      var loBadge = "距低点 " + fmtPct(r.fromLoPct);
      var targetTag = "";
      if (ins.target) {
        var tc = ins.target.upsidePct >= 0 ? "up" : "down";
        targetTag = '<span class="val-pill ' + tc + '">目标价空间 ' + fmtPct(ins.target.upsidePct) + "</span>";
      }
      h += '<div class="val-range-card">' +
        '<div class="val-range-head"><span class="val-range-title">52 周价格位置</span>' +
        '<span class="val-range-meta">当前分位 <b>' + r.posPct.toFixed(0) + "%</b> · " + esc(hiBadge) + " · " + esc(loBadge) + "</span>" + targetTag + "</div>" +
        '<div class="val-range-track" role="img" aria-label="52 周价格区间位置 ' + r.posPct.toFixed(0) + '%">' +
        '<div class="val-range-fill" style="width:' + r.posPct.toFixed(1) + '%"></div>' +
        '<span class="val-range-dot" style="left:' + r.posPct.toFixed(1) + '%" title="当前价 ' + esc(fmtPrice(r.cur, s.currency)) + '"></span>' +
        (ins.target && ins.target.posPct !== null
          ? '<span class="val-range-target" style="left:' + ins.target.posPct.toFixed(1) + '%" title="分析师平均目标价 ' + esc(v.target || "") + '"></span>'
          : "") +
        "</div>" +
        '<div class="val-range-ends"><span>52W 低 ' + esc(fmtPrice(r.lo, s.currency)) + (s.lo52Date ? ' <em class="muted">' + esc(s.lo52Date) + "</em>" : "") + "</span>" +
        "<span>当前 " + esc(fmtPrice(r.cur, s.currency)) + "</span>" +
        "<span>52W 高 " + esc(fmtPrice(r.hi, s.currency)) + (s.hi52Date ? ' <em class="muted">' + esc(s.hi52Date) + "</em>" : "") + "</span></div>" +
        "</div>";
    }

    var peFwdSub = "";
    if (ins.pe) {
      peFwdSub = "较 TTM " + fmtPct(ins.pe.deltaPct) + " · 隐含盈利 " + fmtPct(ins.pe.impliedGrowthPct);
    }
    var ocfSub = isNum(ins.ocfYieldPct) ? ("OCF 收益率 " + ins.ocfYieldPct.toFixed(2) + "%") : "";
    var fcfSubParts = [];
    if (isNum(ins.fcfYieldPct)) fcfSubParts.push("FCF 收益率 " + ins.fcfYieldPct.toFixed(2) + "%");
    if (v.fcfStale) fcfSubParts.push("历史口径（截至 " + (v.fcfAsOf || "前期") + "，最新季现金流未齐）");
    else if (v.fcfAsOf) fcfSubParts.push("截至 " + v.fcfAsOf);
    var fcfSub = fcfSubParts.join(" · ");
    var cashSub = isNum(ins.cashDebtRatio) ? ("现金 / 总债务 " + ins.cashDebtRatio.toFixed(2) + "x") : "";
    var netCashSub = isNum(ins.netCashPct) ? ("占总市值 " + (ins.netCashPct > 0 ? "+" : ins.netCashPct < 0 ? "−" : "") + Math.abs(ins.netCashPct).toFixed(2) + "%") : "";
    var targetSubParts = [];
    if (ins.target) targetSubParts.push((ins.target.upsidePct >= 0 ? "隐含上行 " : "高于目标价 ") + fmtPct(ins.target.upsidePct));
    if (v.consensus) targetSubParts.push("评级：" + v.consensus);
    var targetSub = targetSubParts.join(" · ");
    var targetCls = ins.target ? (ins.target.upsidePct > 0 ? "up" : ins.target.upsidePct < 0 ? "down" : "") : "";

    h += '<div class="stats">' +
      stat("市盈率（TTM）", isNum(v.peTtm) ? v.peTtm.toFixed(2) + " 倍" : "不适用", isNum(v.peTtm) ? "" : "亏损或暂无数据") +
      stat("预期市盈率", isNum(v.peFwd) ? v.peFwd.toFixed(2) + " 倍" : "—", peFwdSub) +
      stat("经营现金流（TTM）", v.ocfTtm || "—", ocfSub) +
      stat("自由现金流（TTM）", v.fcfTtm || "—", fcfSub) +
      stat("现金及等价物", v.cash || "—", cashSub) +
      stat("总债务", v.debt || "—") +
      stat("净现金 / 净负债", v.netCash || "—", netCashSub) +
      stat("分析师平均目标价", v.target || "—", targetSub, targetCls) +
      "</div>";
    var neText = v.nextEarnings || "官方未公布 / 暂无权威日程";
    var neBadge = v.nextEarningsSource ? ' <span class="src-badge src-auto">' + esc(v.nextEarningsSource) + "</span>" : "";
    h += '<div class="subhead"><div class="h">下次财报</div><div class="secondary">' + esc(neText) + neBadge + "</div></div>";
    h += '<p class="note">估值、现金流与资产负债数据来源：' + esc(v.asOf || "Yahoo Finance") + '（<a href="https://finance.yahoo.com/quote/' + encodeURIComponent(s.ticker) + '" target="_blank" rel="noopener noreferrer">Yahoo Finance ↗</a>）。TTM 为过去 12 个月，FCF 收益率与目标价空间按当前价实时计算。下次财报日期仅展示 Yahoo Finance 实时抓取日程，以公司官方公告为准。</p>';
    return h;
  }

  function moduleNews(s) {
    var news = (s.news || []).filter(function (n) { return n && n.source && n.url && /^https?:\/\//i.test(n.url); });
    var cats = ["全部", "财报", "业务", "市场"];
    var h = '<div class="filters">' + cats.map(function (c) {
      var n = c === "全部" ? news.length : news.filter(function (x) { return x.cat === c; }).length;
      return '<button type="button" data-news="' + c + '" aria-pressed="' + (state.newsFilter === c) + '">' + c + " " + n + "</button>";
    }).join("") + "</div>";
    var items = news.filter(function (x) { return state.newsFilter === "全部" || x.cat === state.newsFilter; });
    if (!items.length) return h + '<p class="muted">该分类下暂无收录的新闻，可切换到“全部”。</p>';
    h += "<div>" + items.map(function (n) {
      var badge = n.auto ? '<span class="src-badge src-auto">Yahoo Finance 自动抓取</span>' : '<span class="src-badge src-curated">已核验原链</span>';
      var dispTitle = n.titleZh || n.title;
      var dispSum = n.summaryZh || n.summary || "";
      var dispSrc = n.sourceZh || n.source || "";
      var hasOrig = !!((n.titleZh && n.titleZh !== n.title) || (n.summaryZh && n.summary && n.summaryZh !== n.summary));
      var untranslated = !n.titleZh && /[A-Za-z]{4,}/.test(n.title || "") && !/[\u4e00-\u9fff]/.test(n.title || "");
      var origBtn = hasOrig ? '<button type="button" class="td-orig-btn news-orig-btn" data-news-orig="1" aria-expanded="false">看原文</button>' : "";
      var rawTag = untranslated ? '<span class="td-read-pill">原文 · 待译</span>' : "";
      var origBox = hasOrig
        ? '<div class="news-orig-box" lang="en" hidden>' +
            '<div class="news-orig-t">' + esc(n.title) + "</div>" +
            (n.summary ? '<div class="news-orig-s">' + esc(n.summary) + "</div>" : "") +
          "</div>"
        : "";
      return '<div class="news-item"><div class="news-meta"><span>' + esc(n.date) + '</span><span class="tag">' + esc(n.cat) + "</span><span>" + esc(dispSrc) + "</span>" + badge + rawTag + origBtn + "</div>" +
        '<a class="news-title" href="' + esc(safeUrl(n.url)) + '" target="_blank" rel="noopener noreferrer">' + esc(dispTitle) + "</a>" +
        (dispSum ? '<div class="news-sum">' + esc(dispSum) + "</div>" : "") +
        origBox + "</div>";
    }).join("") + "</div>";
    return h;
  }


  // ---------------------------------------------------------------- 多 Tab 导航
  var TAB_META = {
    today: { label: "今日关注", short: "今日", icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.3"/><path d="M12 19.2v2.3"/><path d="M4.9 4.9l1.6 1.6"/><path d="M17.5 17.5l1.6 1.6"/><path d="M2.5 12h2.3"/><path d="M19.2 12h2.3"/><path d="M4.9 19.1l1.6-1.6"/><path d="M17.5 6.5l1.6-1.6"/></svg>' },
    overview: { label: "总览持仓", short: "总览", icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="7.5" height="7.5" rx="1.8"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.8"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.8"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.8"/></svg>' },
    stocks: { label: "个股研究", short: "个股", icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 19V5"/><path d="M4 19h16"/><path d="M7 15l4-5 3 3 5-7"/></svg>' },
    screener: { label: "公司筛选", short: "筛选", icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5h18l-7 8v5l-4 2v-7L3 5z"/></svg>' },
    macro: { label: "宏观数据", short: "宏观", icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.6 2.6 3.9 5.6 3.9 9s-1.3 6.4-3.9 9c-2.6-2.6-3.9-5.6-3.9-9S9.4 5.6 12 3z"/></svg>' },
    calendar: { label: "事件日历", short: "日历", icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2.2"/><path d="M3 10h18"/><path d="M8 3v4"/><path d="M16 3v4"/><path d="M8 14h2"/><path d="M14 14h2"/><path d="M8 17.5h2"/></svg>' }
  };

  function tabButton(t, mobile) {
    var m = TAB_META[t], on = state.tab === t;
    return '<button type="button" class="' + (mobile ? "btab" : "ptab") + '" role="tab" data-tab="' + t + '" aria-selected="' + on + '"' + (on ? ' aria-current="page"' : "") + '>' +
      '<span class="tab-ic">' + m.icon + "</span><span class=\"tab-label\">" + (mobile ? m.short : m.label) + "</span></button>";
  }
  function syncTabBar(bar, mobile) {
    if (!bar) return;
    var btns = bar.querySelectorAll("button[data-tab]");
    if (btns.length !== TABS.length) {
      bar.innerHTML = TABS.map(function (t) { return tabButton(t, mobile); }).join("");
      return;
    }
    for (var i = 0; i < btns.length; i++) {
      var on = btns[i].getAttribute("data-tab") === state.tab;
      btns[i].setAttribute("aria-selected", String(on));
      if (on) btns[i].setAttribute("aria-current", "page");
      else btns[i].removeAttribute("aria-current");
    }
  }
  function renderTabs() {
    syncTabBar($("#primary-tabs"), false);
    syncTabBar($("#bottom-tabs"), true);
    document.body.setAttribute("data-tab", state.tab);
  }

  function subtabsHtml(kind, items, labels, active) {
    return '<div class="subtabs subtabs-' + kind + '" role="tablist" aria-label="' + (kind === "stock" ? "个股研究分类" : "宏观数据分类") + '">' + items.map(function (k) {
      var on = k === active;
      return '<button type="button" class="subtab" role="tab" data-subtab="' + kind + ":" + k + '" aria-selected="' + on + '">' + esc(labels[k]) + "</button>";
    }).join("") + "</div>";
  }

  function saveTabs() {
    try { localStorage.setItem(LS_TABS, JSON.stringify({ tab: state.tab, stockSub: state.stockSub, macroSub: state.macroSub, stock: state.lastStock })); } catch (e) {}
    writeHash();
  }
  function hashFor() {
    if (state.tab === "stocks") return "#stocks/" + state.stockSub + (state.view && state.view !== "TODAY" && state.view !== "ALL" && state.view !== "MACRO" ? "/" + encodeURIComponent(state.view) : "");
    if (state.tab === "macro") return "#macro/" + state.macroSub;
    return "#" + state.tab;
  }
  var writingHash = false;
  var navPush = false;      // 本次渲染来自用户主动导航：hash 变化时写入一条新的历史记录
  var historyReady = false; // 首次渲染（初始默认值规范化）始终使用 replaceState
  function markNav() { navPush = true; }
  function writeHash() {
    var h = hashFor();
    var push = navPush && historyReady;
    navPush = false;
    historyReady = true;
    if (location.hash === h) return;
    writingHash = true;
    try {
      if (push) history.pushState(null, "", h);
      else history.replaceState(null, "", h);
    } catch (e) { try { location.hash = h; } catch (e2) {} }
    setTimeout(function () { writingHash = false; }, 0);
  }
  function parseHash() {
    var h = String(location.hash || "").replace(/^#\/?/, "");
    if (!h) return null;
    var parts = h.split("/").map(function (x) { try { return decodeURIComponent(x); } catch (e) { return x; } });
    var tab = parts[0];
    if (TABS.indexOf(tab) < 0) return null;
    var o = { tab: tab };
    if (tab === "stocks") {
      if (parts[1] && STOCK_SUBS[parts[1]]) o.stockSub = parts[1];
      if (parts[2]) o.stock = parts[2].trim().toUpperCase();
    } else if (tab === "macro" && parts[1] && MACRO_SUBS.indexOf(parts[1]) >= 0) o.macroSub = parts[1];
    return o;
  }
  function applyTabState(o) {
    if (!o) return;
    if (o.tab && TABS.indexOf(o.tab) >= 0) state.tab = o.tab;
    if (o.stockSub && STOCK_SUBS[o.stockSub]) state.stockSub = o.stockSub;
    if (o.macroSub && MACRO_SUBS.indexOf(o.macroSub) >= 0) state.macroSub = o.macroSub;
  }
  function loadTabs() {
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(LS_TABS) || "null"); } catch (e) {}
    if (saved && typeof saved === "object") {
      if (saved.stockSub && STOCK_SUBS[saved.stockSub]) state.stockSub = saved.stockSub;
      if (saved.macroSub && MACRO_SUBS.indexOf(saved.macroSub) >= 0) state.macroSub = saved.macroSub;
      if (typeof saved.stock === "string") state.lastStock = saved.stock;
    }
    // 每次进入页面默认优先展示「今日关注」，除非地址栏带有明确的深链 hash
    state.tab = "today";
    var fromHash = parseHash();
    if (fromHash) {
      applyTabState(fromHash);
      if (fromHash.stock) state.pendingHashStock = fromHash.stock;
    }
  }
  function setTab(tab) {
    if (TABS.indexOf(tab) < 0) return;
    markNav();
    state.tab = tab;
  }
  function openStock(ticker, sub) {
    markNav();
    if (ticker) { state.view = ticker; state.lastStock = ticker; }
    if (sub && STOCK_SUBS[sub]) state.stockSub = sub;
    state.tab = "stocks";
  }

  function stockHeaderQuote(s) {
    var price = s.price, pct = s.dayPct, cur = s.currency, loading = false, isLive = false, shortTag = "实时", ext = null;
    if (s.dynamic && window.StockDashHooks && window.StockDashHooks.getDynOverviewData) {
      var m = window.StockDashHooks.getDynOverviewData(s);
      price = m.price; pct = m.dayPct; cur = m.currency; loading = !!m.loading && !isNum(m.price);
      if (window.StockLiveQuotes && typeof window.StockLiveQuotes.getExtended === "function") ext = window.StockLiveQuotes.getExtended(s.ticker);
    } else if (!s.pending) {
      var sq = resolvedStockQuote(s);
      price = sq.price; pct = sq.dayPct; cur = sq.currency; isLive = sq.isLive; shortTag = sq.shortTag || "实时"; ext = sq.ext;
    }
    if (s.pending) return '<span class="sh-price muted">待更新</span>';
    if (!isNum(price)) return '<span class="sh-price muted">' + (loading ? "加载中…" : "—") + "</span>";
    var extChip = "";
    if (ext && isNum(ext.price)) {
      var extCls = ext.type === "POST_MKT" ? "lq-ext-badge lq-ext-post" : "lq-ext-badge lq-ext-pre";
      extChip = '<span class="sh-ext"><span class="' + extCls + '">' + esc(ext.label || "盘前") + '</span><span class="lq-ext-px">' + esc(fmtPrice(ext.price, cur || "USD")) + "</span>" +
        (isNum(ext.pct) ? '<span class="lq-ext-pct ' + esc(pctClass(ext.pct)) + '">' + esc(fmtPct(ext.pct)) + "</span>" : "") + "</span>";
    }
    return '<span class="sh-price">' + fmtPrice(price, cur) + '</span><span class="sh-pct ' + pctClass(pct) + '">' + fmtPct(pct) + "</span>" +
      (isLive ? '<span class="lq-tag lq-live" style="margin-left:6px">' + esc(shortTag) + "</span>" : "") + extChip;
  }

  // [FIX-B4] 个股页实时报价局部刷新：仅更新自选芯片、顶部报价与行情前三项指标卡，避免重绘整页导致 K 线 / TradingView iframe 重载
  function refreshStockQuoteDom() {
    if (state.tab !== "stocks") return;
    renderWatchlist();
    var s = findStock(state.view);
    if (!s || s.dynamic || s.pending) return;
    var hq = $("#stock-head-quote");
    if (hq) hq.innerHTML = stockHeaderQuote(s);
    var sq = resolvedStockQuote(s);
    var pEl = document.querySelector('[data-live-stat="price"]');
    if (pEl) {
      pEl.innerHTML = '<div class="l">' + esc(sq.label) + '</div><div class="v">' + esc(fmtPrice(sq.price, s.currency)) + '</div>' + (sq.sub ? '<div class="d">' + esc(sq.sub) + "</div>" : "");
    }
    var dEl = document.querySelector('[data-live-stat="dayPct"]');
    if (dEl) {
      dEl.innerHTML = '<div class="l">当日涨跌</div><div class="v ' + esc(pctClass(sq.dayPct)) + '">' + esc(fmtPct(sq.dayPct)) + '</div>' + (sq.isLive ? '<div class="d">' + esc(sq.shortTag || "实时") + "</div>" : (sq.why ? '<div class="d">' + esc(sq.why) + "，沿用快照</div>" : ""));
    }
    var eEl = document.querySelector('[data-live-stat="ext"]');
    if (eEl) {
      if (sq.ext && isNum(sq.ext.price)) {
        eEl.hidden = false;
        eEl.innerHTML = '<div class="l">美股' + esc(sq.ext.label || "盘前") + '（' + esc(sq.ext.source || "CNBC") + '）</div><div class="v">' + esc(fmtPrice(sq.ext.price, s.currency || "USD")) + '</div><div class="d"><span class="' + esc(pctClass(sq.ext.pct)) + '">' + esc(fmtPct(sq.ext.pct)) + "</span>" + (sq.ext.time ? " · " + esc(sq.ext.time) : "") + (sq.ext.volume ? " · 量 " + esc(sq.ext.volume) : "") + "</div>";
      } else {
        eEl.hidden = true;
        eEl.innerHTML = "";
      }
    }
    var fEl = document.querySelector('[data-live-fast-slot="1"]');
    if (fEl) fEl.innerHTML = fastToggleBtnHtml() + wsToggleBtnHtml();
    var valBody = document.querySelector('[data-module="valuation"] .card-body');
    if (valBody && !state.collapsed.valuation) valBody.innerHTML = moduleValuation(s);
  }

  function patchStockCard(mod, focusSelector) {
    if (state.tab !== "stocks" || !state.data) return false;
    var s = findStock(state.view);
    if (!s || s.dynamic || s.pending) return false;
    var card = document.querySelector('[data-module="' + mod + '"]');
    if (!card) return false;
    var body = card.querySelector ? card.querySelector(".card-body") : null;
    if (!body) return false;
    if (mod === "financials") body.innerHTML = moduleFinancials(s);
    else if (mod === "news") body.innerHTML = moduleNews(s);
    else if (mod === "valuation") body.innerHTML = moduleValuation(s);
    else return false;
    if (focusSelector && card.querySelector) {
      var target = card.querySelector(focusSelector);
      if (target && target.focus) try { target.focus({ preventScroll: true }); } catch (e) {}
    }
    return true;
  }

  function patchStockCollapse(mod) {
    if (state.tab !== "stocks" || !state.data) return false;
    var s = findStock(state.view);
    if (!s || s.dynamic || s.pending) return false;
    var card = document.querySelector('[data-module="' + mod + '"]');
    if (!card || !card.classList) return false;
    var collapsed = !!state.collapsed[mod];
    var titleBtn = card.querySelector ? card.querySelector('[data-collapse="' + mod + '"]') : null;
    var stateSpan = titleBtn && titleBtn.querySelector ? titleBtn.querySelector(".state") : null;
    var existingBody = card.querySelector ? card.querySelector(".card-body") : null;
    if (collapsed) {
      if (mod === "price" && window.StockKline && typeof window.StockKline.unmount === "function") {
        var host = card.querySelector ? card.querySelector("#stock-kline-host") : null;
        if (host) window.StockKline.unmount(host);
      }
      if (existingBody && existingBody.parentNode) existingBody.parentNode.removeChild(existingBody);
      card.classList.add("collapsed");
      if (titleBtn) titleBtn.setAttribute("aria-expanded", "false");
      if (stateSpan) stateSpan.textContent = "展开 ▾";
      return true;
    }
    var html = null;
    if (mod === "valuation") html = moduleValuation(s);
    else if (mod === "financials") html = moduleFinancials(s);
    else if (mod === "news") html = moduleNews(s);
    else return false;
    card.classList.remove("collapsed");
    if (titleBtn) titleBtn.setAttribute("aria-expanded", "true");
    if (stateSpan) stateSpan.textContent = "收起 ▴";
    if (existingBody) {
      existingBody.innerHTML = html;
    } else if (document.createElement && card.appendChild) {
      var div = document.createElement("div");
      div.className = "card-body";
      div.innerHTML = html;
      card.appendChild(div);
    } else {
      return false;
    }
    return true;
  }

  function subModules() {
    var group = STOCK_SUBS[state.stockSub] || STOCK_SUBS.market;
    return state.order.filter(function (m) { return group.indexOf(m) >= 0; });
  }

  function cardHtml(m, body, col, pos, total) {
    return '<section class="card' + (col ? " collapsed" : "") + '" data-module="' + m + '">' +
      '<div class="card-head" draggable="true" data-drag="' + m + '">' +
      '<span class="handle" title="拖动调整顺序" aria-hidden="true">⋮⋮</span>' +
      '<button type="button" class="card-title" data-collapse="' + m + '" aria-expanded="' + (!col) + '"><span class="name">' + MODULE_TITLES[m] + '</span><span class="state">' + (col ? "展开 ▾" : "收起 ▴") + "</span></button>" +
      (total > 1 ? '<button type="button" class="icon-btn" data-move="' + m + '" data-dir="-1" aria-label="上移"' + (pos === 0 ? " disabled" : "") + ">↑</button>" +
      '<button type="button" class="icon-btn" data-move="' + m + '" data-dir="1" aria-label="下移"' + (pos === total - 1 ? " disabled" : "") + ">↓</button>" : "") +
      "</div>" + (col ? "" : '<div class="card-body">' + body + "</div>") + "</section>";
  }

  function stockSubtabsHtml() {
    return subtabsHtml("stock", ["market", "earnings", "filings"], STOCK_SUB_LABELS, state.stockSub);
  }

  function renderStock(s) {
    var visible = subModules();
    var h = '<div class="section-head stock-head"><h2 class="stock-title">' + esc(s.name || s.ticker) + '<span class="t">' + esc(s.ticker) + "</span>" +
      (s.exchange || s.note ? '<span class="n">' + esc([s.exchange, s.note].filter(Boolean).join(" · ")) + "</span>" : "") + "</h2>" +
       '<div class="stock-head-quote" id="stock-head-quote">' + stockHeaderQuote(s) + "</div>" +
      '<div class="toolbar spacer">' + (window.StockPortfolio ? window.StockPortfolio.renderStockActionBtn(s) : "") + (window.StockNotes ? window.StockNotes.renderStockActionBtn(s) : "") + (window.StockCompare ? window.StockCompare.renderStockActionBtn(s) : "") + seg("cols", state.cols, [["1", "单列"], ["2", "双列"]]) + "</div></div>";
    if (window.StockPortfolio && window.StockPortfolio.renderStockStrip) h += window.StockPortfolio.renderStockStrip(s);
    if (window.StockNotes && window.StockNotes.renderStockStrip) h += window.StockNotes.renderStockStrip(s);
    h += stockSubtabsHtml();
    if (s.pending) h += '<div class="card"><p class="muted" style="margin:0">该股票已加入 data/config.json，但尚未抓取到数据。等待下一次自动更新，或在 GitHub Actions 中手动运行一次刷新。</p></div>';
    var hoverInfo = null;
    var tvMounted = false, kxMounted = false;
    if (!s.pending) {
      h += '<div class="grid cols-' + state.cols + '">';
      visible.forEach(function (m, pos) {
        var col = !!state.collapsed[m];
        var body = "";
        if (!col) {
          if (m === "price") { var r = modulePrice(s); body = r.html; hoverInfo = r.hover; tvMounted = !!r.tv; kxMounted = !!r.kline; }
          else if (m === "financials") body = moduleFinancials(s);
          else if (m === "analysis") body = moduleAnalysis(s);
          else if (m === "valuation") body = moduleValuation(s);
          else if (m === "news") body = moduleNews(s);
          else if (window.StockDashHooks && window.StockDashHooks.moduleHtml) body = window.StockDashHooks.moduleHtml(m, s) || "";
        }
        h += cardHtml(m, body, col, pos, visible.length);
      });
      h += "</div>";
    }
    if (s.stale) {
      h = '<div class="stale-banner">数据截至 ' + esc(s.dataAsOf || s.lastCloseDate || "—") + '，本次自动更新失败，当前展示为历史缓存' + (s.lastError ? "（" + esc(s.lastError) + "）" : "") + "。</div>" + h;
    }
    if (s.sources && s.sources.length) {
      h += '<div class="src-foot">数据来源：' + s.sources.map(function (src) {
        return esc(src.type) + '：<a href="' + esc(safeUrl(src.url)) + '" target="_blank" rel="noopener noreferrer">' + esc(src.name) + " ↗</a>";
      }).join(" · ") + (state.data && state.data.updatedAt ? "（" + esc(fmtUpdated(state.data.updatedAt)) + "）" : "") + "</div>";
    } else if (s.source) {
      h += '<p class="note" style="margin-top:16px">数据来源：' + esc(s.source) + "</p>";
    }
    return { html: h, hover: hoverInfo, tv: tvMounted, kline: kxMounted };
  }

  function renderMacroTab() {
    var sub = MACRO_SUBS.indexOf(state.macroSub) >= 0 ? state.macroSub : "overview";
    var body = window.StockDashHooks && window.StockDashHooks.moduleHtml ? window.StockDashHooks.moduleHtml(sub, null) || "" : "";
    return '<div class="section-head macro-head"><h2 class="stock-title">宏观数据 <span class="n">美联储 FOMC · 非农 · CPI · PCE（官方来源）</span></h2></div>' +
      subtabsHtml("macro", MACRO_SUBS, MACRO_SUB_LABELS, sub) +
      (sub === "overview" ? "" : '<div class="macro-partial" id="macro-partial" data-scope="' + sub + '"></div>') +
      '<section class="card macro-card" data-module="' + sub + '"><div class="card-body">' + (body || '<p class="muted">宏观数据模块加载中…</p>') + "</div></section>";
  }

  var dynInfo = null;
  var lastView = null;
  function syncViewWithTab() {
    // 外部代码（搜索、宏观日历跳转、键盘选择等）把 state.view 改成某只股票时，自动切到「个股研究」
    if (lastView !== null && state.view !== lastView && state.view !== "TODAY" && state.view !== "ALL" && state.view !== "MACRO") {
      state.tab = "stocks";
      state.lastStock = state.view;
    }
    if (state.tab === "today") state.view = "TODAY";
    else if (state.tab === "overview") state.view = "ALL";
    else if (state.tab === "calendar") state.view = "MACRO";
    else if (state.tab === "stocks") {
      if (state.view === "TODAY" || state.view === "ALL" || state.view === "MACRO" || !state.view || !findStock(state.view)) {
        var want = state.lastStock && findStock(state.lastStock) ? state.lastStock : null;
        if (!want) {
          var first = state.stocks.filter(function (x) { return !x.preview; })[0] || state.stocks[0];
          want = first ? first.ticker : null;
        }
        state.view = want || "ALL";
        if (!want) state.tab = "overview";
      }
      if (state.view !== "ALL" && state.view !== "TODAY") state.lastStock = state.view;
    }
    // macro / screener：保留 state.view 为上次的股票代码，便于回到个股
  }

  function render() {
    if (!state.data) return;
    var oldKx = $("#kx-host");
    if (oldKx && window.StockKline && typeof window.StockKline.unmount === "function") {
      window.StockKline.unmount(oldKx);
    }
    state.stocks = buildStocks();
    if (window.StockDashHooks && window.StockDashHooks.beforeRender) window.StockDashHooks.beforeRender();
    state.stocks = buildStocks();
    syncViewWithTab();
    renderTabs();
    renderWatchlist();
    var app = $("#app");
    var hover = null;
    var tvStock = null, kxStock = null;
    dynInfo = null;
    if (state.tab === "today") {
      if (window.StockDashHooks && window.StockDashHooks.renderToday) window.StockDashHooks.renderToday(app);
      else app.innerHTML = '<p class="muted">今日关注模块加载中…</p>';
    } else if (state.tab === "overview") {
      app.innerHTML = renderOverview();
      mountTickerTape();
    } else if (state.tab === "calendar") {
      if (window.StockDashHooks && window.StockDashHooks.renderMacro) window.StockDashHooks.renderMacro(app);
      else app.innerHTML = '<p class="muted">宏观日历模块加载中…</p>';
    } else if (state.tab === "screener") {
      if (window.StockDashHooks && window.StockDashHooks.renderScreener) window.StockDashHooks.renderScreener(app);
      else app.innerHTML = '<p class="muted">公司筛选模块加载中…</p>';
    } else if (state.tab === "macro") {
      app.innerHTML = renderMacroTab();
    } else {
      var s = findStock(state.view) || state.stocks[0];
      if (!s) { app.innerHTML = '<p class="muted">没有可显示的股票，请检查 data/config.json。</p>'; lastView = state.view; return; }
      state.view = s.ticker;
      if (s.dynamic && window.StockDashHooks && window.StockDashHooks.ensureOverviewData) window.StockDashHooks.ensureOverviewData([s]);
      // [FIX-B4] 进入默认追踪股详情页时同样触发实时报价拉取，避免首次直接进个股页一直停留在收盘快照
      if (!s.dynamic && window.StockLiveQuotes) {
        var trackedTickers = state.stocks.filter(function (x) { return !x.preview && !x.dynamic; }).map(function (x) { return x.ticker; });
        if (trackedTickers.indexOf(s.ticker) < 0) trackedTickers.push(s.ticker);
        window.StockLiveQuotes.ensure(trackedTickers);
      }
      var r = s.dynamic && window.StockDashHooks && window.StockDashHooks.renderDynamic ? window.StockDashHooks.renderDynamic(s) : renderStock(s);
      if (s.basePreview && r && typeof r.html === "string") {
        var pinHtml = '<button type="button" class="btn pin-btn" data-sd-pin="' + esc(s.ticker) + '">+ 加入自选</button><span class="preview-note">预览中（未在自选）</span>';
        if (r.html.indexOf('<div class="toolbar spacer">') >= 0) {
          r.html = r.html.replace('<div class="toolbar spacer">', '<div class="toolbar spacer">' + pinHtml);
        } else {
          r.html = '<div class="toolbar spacer">' + pinHtml + "</div>" + r.html;
        }
      }
      app.innerHTML = r.html;
      hover = r.hover;
      if (r.tv && !s.dynamic) tvStock = s;
      if (r.kline && !s.dynamic) kxStock = s;
      dynInfo = s.dynamic ? { s: s, info: r } : null;
    }
    lastView = state.view;
    saveTabs();
    if (window.StockDashHooks && window.StockDashHooks.afterRender) window.StockDashHooks.afterRender(dynInfo ? dynInfo.s : null, dynInfo ? dynInfo.info : null);
    dynInfo = null;
    if (tvStock) mountAdvancedChart(tvStock);
    if (kxStock && window.StockKline) {
      var kxHost = $("#kx-host");
      window.StockKline.mount(kxHost, klineSourceFor(kxStock));
      enrichKlineEvents(kxHost, kxStock);
    }
  }

  // ---------------------------------------------------------------- interactions
  function moveTo(from, to) {
    if (!from || from === to) return;
    var next = state.order.filter(function (m) { return m !== from; });
    var idx = next.indexOf(to);
    if (idx < 0) return;
    next.splice(idx, 0, from);
    state.order = next;
  }
  function moveBy(id, dir) {
    var vis = subModules();
    var vi = vis.indexOf(id);
    var target = vis[vi + dir];
    if (target === undefined) return;
    var i = state.order.indexOf(id), j = state.order.indexOf(target);
    state.order[i] = target; state.order[j] = id;
  }

  function bindEvents() {
    document.addEventListener("click", function (e) {
      var tb = e.target.closest("button[data-tab],[data-subtab]");
      if (tb) {
        if (tb.hasAttribute("data-tab")) {
          var nt = tb.getAttribute("data-tab");
          markNav();
          var changed = nt !== state.tab;
          state.tab = nt;
          saveLayout();
          if (changed) window.scrollTo({ top: 0, behavior: "auto" });
          render();
        } else {
          var parts = tb.getAttribute("data-subtab").split(":");
          var prevSub = parts[0] === "stock" ? state.stockSub : state.macroSub;
          markNav();
          if (parts[0] === "stock" && STOCK_SUBS[parts[1]]) state.stockSub = parts[1];
          else if (parts[0] === "macro" && MACRO_SUBS.indexOf(parts[1]) >= 0) state.macroSub = parts[1];
          saveLayout();
          if (parts[1] !== prevSub) window.scrollTo({ top: 0, behavior: "auto" });
          render();
        }
        return;
      }
      var origBtn = e.target.closest ? e.target.closest("[data-news-orig]") : null;
      if (origBtn) {
        var item = origBtn.closest ? origBtn.closest(".news-item") : null;
        var box = item ? item.querySelector(".news-orig-box") : null;
        if (box) {
          var opening = box.hidden;
          box.hidden = !opening;
          origBtn.setAttribute("aria-expanded", String(opening));
          origBtn.textContent = opening ? "收起原文" : "看原文";
        }
        return;
      }
      var t = e.target.closest("[data-view],[data-seg],[data-action],[data-collapse],[data-move],[data-news],[data-sort]");
      if (!t) return;
      if (t.hasAttribute("data-view")) {
        var v = t.getAttribute("data-view");
        var prevTab = state.tab, prevView = state.view;
        markNav();
        if (v === "TODAY") state.tab = "today";
        else if (v === "ALL") state.tab = "overview";
        else if (v === "MACRO") state.tab = "calendar";
        else { state.view = v; state.lastStock = v; state.tab = "stocks"; }
        if (v !== "TODAY" && v !== "ALL" && v !== "MACRO" && (prevTab !== "stocks" || prevView !== v)) setTimeout(function () { window.scrollTo({ top: 0, behavior: "auto" }); }, 0);
      }
      else if (t.hasAttribute("data-seg")) {
        var name = t.getAttribute("data-seg"), val = t.getAttribute("data-val");
        state[name] = val;
        if (name === "priceMode") savePriceMode();
        if (name === "cmpRange" && state.tab === "overview") {
          saveLayout();
          if (patchOverviewCompare(val)) return;
        }
        if (name === "finMode" && state.tab === "stocks") {
          saveLayout();
          if (patchStockCard("financials", 'button[data-seg="finMode"][data-val="' + val + '"]')) return;
        }
      } else if (t.getAttribute("data-action") === "reset") { resetLayout(); return; }
      else if (t.getAttribute("data-action") === "manage-watchlist") { openWatchlistModal(); return; }
      else if (t.getAttribute("data-action") === "toggle-live-fast") {
        if (window.StockLiveQuotes && typeof window.StockLiveQuotes.setFastMode === "function") {
          window.StockLiveQuotes.setFastMode(!window.StockLiveQuotes.isFastMode());
        }
        return;
      }
      else if (t.getAttribute("data-action") === "open-finnhub-modal") { openFinnhubModal(); return; }
      else if (t.hasAttribute("data-collapse")) {
        var m = t.getAttribute("data-collapse");
        state.collapsed[m] = !state.collapsed[m];
        if (state.tab === "stocks") {
          saveLayout();
          if (patchStockCollapse(m)) return;
        }
      }
      else if (t.hasAttribute("data-move")) { moveBy(t.getAttribute("data-move"), Number(t.getAttribute("data-dir"))); }
      else if (t.hasAttribute("data-news")) {
        var nf = t.getAttribute("data-news");
        state.newsFilter = nf;
        if (state.tab === "stocks") {
          saveLayout();
          if (patchStockCard("news", 'button[data-news="' + nf + '"]')) return;
        }
      }
      else if (t.hasAttribute("data-sort")) {
        var k = t.getAttribute("data-sort");
        if (state.sortKey === k) state.sortDir = state.sortDir === 1 ? -1 : 1;
        else { state.sortKey = k; state.sortDir = k === "name" ? 1 : -1; }
        if (state.tab === "overview") {
          saveLayout();
          if (patchOverviewTable(k)) return;
        }
      }
      saveLayout();
      render();
    });
    $("#theme-toggle").addEventListener("click", function () { applyTheme(currentTheme() === "dark" ? "light" : "dark", true); if (state.data) render(); });
    if (window.matchMedia) {
      var mq = window.matchMedia("(prefers-color-scheme: dark)");
      var onChange = function (ev) {
        var saved = null;
        try { saved = localStorage.getItem(LS_THEME); } catch (e) {}
        if (saved !== "light" && saved !== "dark") { applyTheme(ev.matches ? "dark" : "light", false); if (state.data) render(); }
      };
      if (mq.addEventListener) mq.addEventListener("change", onChange);
    }

    // 原生 HTML5 拖拽
    document.addEventListener("dragstart", function (e) {
      var hd = e.target.closest && e.target.closest("[data-drag]");
      if (!hd) return;
      state.dragId = hd.getAttribute("data-drag");
      try { e.dataTransfer.setData("text/plain", state.dragId); e.dataTransfer.effectAllowed = "move"; } catch (err) {}
      var card = hd.closest(".card");
      if (card) setTimeout(function () { card.classList.add("dragging"); }, 0);
    });
    document.addEventListener("dragover", function (e) {
      if (!state.dragId) return;
      var card = e.target.closest && e.target.closest(".card[data-module]");
      if (!card) return;
      e.preventDefault();
      try { e.dataTransfer.dropEffect = "move"; } catch (err) {}
      document.querySelectorAll(".card.drop-target").forEach(function (c) { if (c !== card) c.classList.remove("drop-target"); });
      if (card.getAttribute("data-module") !== state.dragId) card.classList.add("drop-target");
    });
    document.addEventListener("dragleave", function (e) {
      var card = e.target.closest && e.target.closest(".card[data-module]");
      if (card && !(e.relatedTarget && card.contains(e.relatedTarget))) card.classList.remove("drop-target");
    });
    document.addEventListener("drop", function (e) {
      if (!state.dragId) return;
      var card = e.target.closest && e.target.closest(".card[data-module]");
      if (!card) return;
      e.preventDefault();
      moveTo(state.dragId, card.getAttribute("data-module"));
      state.dragId = null;
      saveLayout();
      render();
    });
    document.addEventListener("dragend", function () {
      state.dragId = null;
      document.querySelectorAll(".card.dragging,.card.drop-target").forEach(function (c) { c.classList.remove("dragging", "drop-target"); });
    });
  }

  // ---------------------------------------------------------------- Watchlist Manager Modal
  var wlModalEl = null;
  var wlMsg = { text: "", kind: "" };

  function ensureWlModal() {
    if (wlModalEl) return wlModalEl;
    wlModalEl = document.createElement("div");
    wlModalEl.className = "earn-modal wl-modal";
    wlModalEl.id = "wl-modal";
    wlModalEl.hidden = true;
    document.body.appendChild(wlModalEl);
    wlModalEl.addEventListener("click", function (e) {
      if (e.target.hasAttribute("data-wl-close") || e.target.closest("[data-wl-close]")) { closeWatchlistModal(); return; }
      var mv = e.target.closest("[data-wl-move]");
      if (mv) {
        watchlistApi.move(mv.getAttribute("data-wl-move"), Number(mv.getAttribute("data-wl-dir")));
        wlMsg = { text: "", kind: "" };
        render();
        renderWatchlistModal();
        return;
      }
      var rm = e.target.closest("[data-wl-remove]");
      if (rm) {
        var tk = rm.getAttribute("data-wl-remove");
        if (!watchlistApi.remove(tk)) {
          wlMsg = { text: "至少保留 1 只自选股。", kind: "err" };
        } else {
          wlMsg = { text: "已移除 " + tk, kind: "ok" };
          saveLayout();
          render();
        }
        renderWatchlistModal();
        return;
      }
      if (e.target.closest("[data-wl-reset]")) {
        var defN = defaultTickers().length;
        if (!window.confirm("确定恢复为默认 " + defN + " 只自选股吗？当前自定义的自选股与排序将被覆盖。")) return;
        watchlistApi.resetDefaults();
        wlMsg = { text: "已恢复默认 " + defN + " 只自选股。", kind: "ok" };
        saveLayout();
        render();
        renderWatchlistModal();
        return;
      }
      if (e.target.closest("[data-wl-search]")) {
        closeWatchlistModal();
        if (window.StockDashHooks && window.StockDashHooks.focusSearch) window.StockDashHooks.focusSearch();
        return;
      }
      if (e.target.closest("[data-wl-copy]")) {
        var codeStr = watchlistApi.exportCode();
        var outEl = $("#wl-export-code", wlModalEl);
        if (outEl) { outEl.value = codeStr; outEl.hidden = false; }
        copyText(codeStr).then(function (ok) {
          wlMsg = { text: ok ? ("已复制配置码（" + wl.order.length + " 只自选股），可在另一台设备导入。") : "已生成配置码，请手动复制下方文本框内容。", kind: "ok" };
          renderWatchlistModal(codeStr);
        });
        return;
      }
      if (e.target.closest("[data-wl-import]")) {
        var inp = $("#wl-import-input", wlModalEl);
        if (!inp || !String(inp.value || "").trim()) {
          wlMsg = { text: "请先粘贴配置码。", kind: "err" };
          renderWatchlistModal();
          return;
        }
        var confirmMsg = "确定应用导入的配置码吗？当前自选股列表与排序将被覆盖。";
        try {
          var peek = wlDecode(inp.value);
          if (peek && typeof peek === "object" && Object.prototype.hasOwnProperty.call(peek, "p")) {
            var pEmpty = !peek.p || typeof peek.p !== "object" || !Object.keys(peek.p).length;
            confirmMsg = pEmpty
              ? "确定应用导入的配置码吗？该配置码包含持仓信息：自选股列表与持仓记录都将同时被覆盖；且其中持仓为空，现有持仓记录将被清除。"
              : "确定应用导入的配置码吗？该配置码包含持仓信息：自选股列表与持仓记录都将同时被覆盖。";
          }
        } catch (ePeek) {}
        if (!window.confirm(confirmMsg)) return;
        var res = watchlistApi.importCode(inp ? inp.value : "");
        if (res.ok && inp) inp.value = "";
        if (res.ok) {
          wlMsg = { text: "导入成功，已更新为 " + res.count + " 只自选股。", kind: "ok" };
          saveLayout();
          render();
        } else {
          wlMsg = { text: res.error, kind: "err" };
        }
        renderWatchlistModal();
        return;
      }
    });
    document.addEventListener("keydown", function (e) {
      handleModalKeydown(wlModalEl, e, closeWatchlistModal);
    });
    return wlModalEl;
  }

  function renderWatchlistModal(exportedCode) {
    var m = ensureWlModal();
    var prevImportEl = $("#wl-import-input", m);
    var prevImportText = prevImportEl ? prevImportEl.value : "";
    var baseMap = baseStockMap();
    var canRemove = wl.order.length > 1;
    var itemsHtml = wl.order.map(function (t, idx) {
      var b = baseMap[t];
      var c = wl.custom[t];
      var name = b ? (b.name || t) : (c ? (c.zh || c.en || t) : t);
      var mk = (c && c.market) || (/\.HK$/i.test(t) ? "HK" : /\.(SS|SZ|BJ)$/i.test(t) ? "CN" : /\.K[SQ]$/i.test(t) ? "KR" : "US");
      var tag = b ? "默认追踪" : (mk === "HK" ? "港股自选" : mk === "CN" ? "A股自选" : mk === "KR" ? "韩股自选" : "美股自选");
      return '<div class="wl-item">' +
        '<div class="wl-item-info">' +
          '<span class="wl-item-idx">' + (idx + 1) + "</span>" +
          '<div class="wl-item-titles"><span class="wl-item-name">' + esc(name) + '</span><span class="wl-item-ticker">' + esc(t) + '</span><span class="tag">' + esc(tag) + "</span></div>" +
        "</div>" +
        '<div class="wl-item-ops">' +
          '<button type="button" class="icon-btn" data-wl-move="' + esc(t) + '" data-wl-dir="-1" aria-label="上移 ' + esc(name) + '"' + (idx === 0 ? " disabled" : "") + ">↑</button>" +
          '<button type="button" class="icon-btn" data-wl-move="' + esc(t) + '" data-wl-dir="1" aria-label="下移 ' + esc(name) + '"' + (idx === wl.order.length - 1 ? " disabled" : "") + ">↓</button>" +
          '<button type="button" class="btn wl-rm-btn" data-wl-remove="' + esc(t) + '"' + (canRemove ? "" : ' disabled title="至少保留 1 只自选股"') + ">移除</button>" +
        "</div></div>";
    }).join("");

    m.innerHTML = '<div class="em-backdrop" data-wl-close></div>' +
      '<div class="em-dialog wl-dialog" role="dialog" aria-modal="true" aria-label="管理自选股">' +
        '<div class="em-head">' +
          '<div class="em-titles">' +
            '<div class="em-company">管理自选股（' + wl.order.length + ' 只）</div>' +
            '<div class="em-sub">调整顺序、增删标的或导出配置码跨设备同步；自动保存在当前浏览器</div>' +
          "</div>" +
          '<button type="button" class="em-close" data-wl-close aria-label="关闭">×</button>' +
        "</div>" +
        '<div class="em-body">' +
          (wlMsg.text ? '<div class="wl-msg ' + (wlMsg.kind === "err" ? "is-err" : "is-ok") + '" role="status">' + esc(wlMsg.text) + "</div>" : "") +
          '<div class="wl-top-actions">' +
            '<button type="button" class="btn em-btn-primary" data-wl-search>+ 搜索添加股票</button>' +
            '<button type="button" class="btn" data-wl-reset>恢复默认 ' + defaultTickers().length + ' 只</button>' +
          "</div>" +
          '<div class="wl-list">' + itemsHtml + "</div>" +
          '<div class="wl-sync">' +
            '<h4>跨设备同步（导出 / 导入）</h4>' +
            '<p class="muted small" style="margin:0 0 8px">无需登录账号：复制配置码发到手机或电脑，粘贴导入即可同步全部自选股与排序。</p>' +
            '<div class="wl-sync-row">' +
              '<button type="button" class="btn" data-wl-copy>复制配置码</button>' +
              '<button type="button" class="btn" data-backup-open="1">全量 JSON 备份中心 →</button>' +
            "</div>" +
            '<input id="wl-export-code" class="wl-code-out" type="text" readonly value="' + esc(exportedCode || "") + '"' + (exportedCode ? "" : " hidden") + ' aria-label="导出的自选股配置码">' +
            '<textarea id="wl-import-input" class="wl-import-ta" rows="2" placeholder="在此粘贴另一台设备复制的配置码…" aria-label="粘贴自选股配置码"></textarea>' +
            '<div class="wl-sync-row"><button type="button" class="btn" data-wl-import>应用导入</button></div>' +
          "</div>" +
        "</div>" +
      "</div>";
    var newImportEl = $("#wl-import-input", m);
    if (newImportEl && prevImportText) newImportEl.value = prevImportText; // 上移/下移/移除后保留已粘贴的配置码
  }

  var wlLastFocus = null;
  function openWatchlistModal() {
    wlLastFocus = document.activeElement;
    wlMsg = { text: "", kind: "" };
    renderWatchlistModal();
    wlModalEl.hidden = false;
    document.documentElement.classList.add("earn-lock");
    var cls = $(".em-close", wlModalEl);
    if (cls) setTimeout(function () { cls.focus(); }, 20);
  }
  function closeWatchlistModal() {
    if (!wlModalEl || wlModalEl.hidden) return;
    wlModalEl.hidden = true;
    if (!document.querySelector(".earn-modal:not([hidden])")) document.documentElement.classList.remove("earn-lock");
    if (wlLastFocus && wlLastFocus.focus) try { wlLastFocus.focus({ preventScroll: true }); } catch (e) {}
    wlLastFocus = null;
  }

  // ---------------------------------------------------------------- Finnhub WebSocket API Key 配置弹窗
  var fhModalEl = null;
  var fhLastFocus = null;
  var fhMsg = { text: "", kind: "" };

  function ensureFinnhubModal() {
    if (fhModalEl) return fhModalEl;
    fhModalEl = document.createElement("div");
    fhModalEl.className = "earn-modal";
    fhModalEl.id = "fh-modal";
    fhModalEl.hidden = true;
    document.body.appendChild(fhModalEl);
    fhModalEl.addEventListener("click", function (e) {
      if (e.target.hasAttribute("data-fh-close") || (e.target.closest && e.target.closest("[data-fh-close]"))) {
        closeFinnhubModal();
        return;
      }
      if (e.target.closest && e.target.closest("[data-fh-save]")) {
        var inp = $("#fh-key-input", fhModalEl);
        var val = inp ? String(inp.value || "").trim() : "";
        if (!val) {
          fhMsg = { text: "请先粘贴 Finnhub API Key，或点击“清除 Key”断开连接。", kind: "err" };
          renderFinnhubModal();
          return;
        }
        if (window.StockLiveQuotes && typeof window.StockLiveQuotes.setFinnhubKey === "function") {
          window.StockLiveQuotes.setFinnhubKey(val);
        }
        fhMsg = { text: "已保存至本机浏览器并尝试建立逐笔直连（无需重复填写）。", kind: "ok" };
        renderFinnhubModal();
        return;
      }
      if (e.target.closest && e.target.closest("[data-fh-clear]")) {
        if (window.StockLiveQuotes && typeof window.StockLiveQuotes.setFinnhubKey === "function") {
          window.StockLiveQuotes.setFinnhubKey("");
        }
        fhMsg = { text: "已清除本地 Key 并断开逐笔连接（自动保持 CNBC 10 秒实时源）。", kind: "ok" };
        renderFinnhubModal();
        return;
      }
    });
    fhModalEl.addEventListener("keydown", function (e) {
      if (e.key === "Escape") { e.preventDefault(); closeFinnhubModal(); return; }
      trapModalFocus(fhModalEl, e);
    });
    return fhModalEl;
  }

  function finnhubStatusText() {
    var LQ = window.StockLiveQuotes;
    var st = LQ && typeof LQ.getWsState === "function" ? LQ.getWsState() : { configured: false, status: "off", error: "", subscribed: [] };
    return !st.configured ? "未配置（当前使用 CNBC 10 秒实时源）"
      : st.status === "connected" ? ("已连接（已订阅 " + st.subscribed.length + " 只美股" + (st.subscribed.length ? "：" + st.subscribed.join("、") : "") + "）")
      : st.status === "connecting" ? "正在连接 wss://ws.finnhub.io…"
      : st.status === "error" ? ("连接异常：" + (st.error || "已自动降级至 CNBC 实时源"))
      : "待机（休市或尚未加载美股列表）";
  }

  function refreshFinnhubModalStatus() {
    if (!fhModalEl || fhModalEl.hidden) return;
    var el = $("#fh-status-text", fhModalEl);
    if (el) el.textContent = finnhubStatusText();
  }

  function renderFinnhubModal() {
    var m = ensureFinnhubModal();
    var LQ = window.StockLiveQuotes;
    var curKey = LQ && typeof LQ.getFinnhubKey === "function" ? LQ.getFinnhubKey() : "";
    var statusText = finnhubStatusText();
    m.innerHTML =
      '<div class="em-backdrop" data-fh-close></div>' +
      '<div class="em-dialog wl-dialog" role="dialog" aria-modal="true" aria-labelledby="fh-modal-title">' +
        '<div class="em-head">' +
          '<h3 id="fh-modal-title">美股逐笔直连（Finnhub WebSocket）</h3>' +
          '<button type="button" class="em-close" data-fh-close aria-label="关闭">✕</button>' +
        "</div>" +
        '<div class="em-body fh-box">' +
          '<p class="muted small" style="margin:0">当前状态：<strong id="fh-status-text">' + esc(statusText) + "</strong></p>" +
          '<div>' +
            '<label for="fh-key-input" class="small" style="display:block;margin-bottom:6px;font-weight:600">Finnhub API Key（仅存本机浏览器，只需填写一次）</label>' +
            '<input id="fh-key-input" class="fh-input" type="password" autocomplete="off" spellcheck="false" placeholder="粘贴你的 Finnhub API Key…" value="' + esc(curKey) + '">' +
          "</div>" +
          (fhMsg.text ? '<p class="fh-msg ' + esc(fhMsg.kind) + '">' + esc(fhMsg.text) + "</p>" : "") +
          '<div class="fh-actions">' +
            '<button type="button" class="btn btn-primary" data-fh-save>保存并连接</button>' +
            '<button type="button" class="btn" data-fh-clear' + (curKey ? "" : " disabled") + ">清除 Key 并断开</button>" +
            '<a class="btn" href="https://finnhub.io/register" target="_blank" rel="noopener noreferrer">免费注册获取 Key ↗</a>' +
          "</div>" +
          '<p class="note" style="margin:0">隐私与降级说明：Key 仅保存在当前浏览器的 <code>localStorage</code>，不会上传到任何服务器或代码仓库。美股开盘时提供 &lt;1 秒逐笔推送（每 500ms 节流刷新防卡顿）；未配置、休市或断线时自动保持 CNBC 10 秒实时源。Finnhub 免费 Key 同一时间仅允许 1 个标签页连接，切换至后台时会自动释放连接。</p>' +
        "</div>" +
      "</div>";
  }

  function openFinnhubModal() {
    fhLastFocus = document.activeElement;
    fhMsg = { text: "", kind: "" };
    renderFinnhubModal();
    fhModalEl.hidden = false;
    document.documentElement.classList.add("earn-lock");
    var inp = $("#fh-key-input", fhModalEl) || $(".em-close", fhModalEl);
    if (inp) setTimeout(function () { inp.focus(); }, 20);
  }

  function closeFinnhubModal() {
    if (!fhModalEl || fhModalEl.hidden) return;
    fhModalEl.hidden = true;
    if (!document.querySelector(".earn-modal:not([hidden])")) document.documentElement.classList.remove("earn-lock");
    if (fhLastFocus && fhLastFocus.focus) try { fhLastFocus.focus({ preventScroll: true }); } catch (e) {}
    fhLastFocus = null;
  }

  // 供 search.js 及各业务模块复用的公共接口
  window.StockDashHooks = window.StockDashHooks || {};
  window.StockDash = {
    state: state,
    watchlist: watchlistApi,
    baseStockMap: baseStockMap,
    refreshFinnhubModalStatus: refreshFinnhubModalStatus,
    MODULES: MODULES,
    MODULE_TITLES: MODULE_TITLES,
    esc: esc,
    safeUrl: safeUrl,
    bjToday: bjToday,
    fmtBjTime: fmtBjTime,
    translateUrl: translateUrl,
    copyText: copyText,
    trapModalFocus: trapModalFocus,
    handleModalKeydown: handleModalKeydown,
    isNum: isNum,
    fmtPrice: fmtPrice,
    fmtPct: fmtPct,
    pctClass: pctClass,
    cssVar: cssVar,
    seg: seg,
    findStock: findStock,
    overviewMetricOf: overviewMetricOf,
    withLiveQuote: withLiveQuote,
    validateLiveQuote: validateLiveQuote,
    refreshStockQuoteDom: refreshStockQuoteDom,
    refreshOverviewDom: refreshOverviewDom,
    render: render,
    openStock: function (ticker, sub) { openStock(ticker, sub); saveLayout(); render(); },
    openMacro: function (sub) {
      markNav();
      state.tab = "macro";
      if (sub && MACRO_SUBS.indexOf(sub) >= 0) state.macroSub = sub;
      saveLayout();
      render();
      window.scrollTo({ top: 0, behavior: "auto" });
    },
    setTab: function (t) { setTab(t); render(); },
    saveLayout: saveLayout,
    markNav: markNav,
    subModules: subModules,
    cardHtml: cardHtml,
    stockSubtabsHtml: stockSubtabsHtml,
    stockHeaderQuote: stockHeaderQuote,
    savePriceMode: savePriceMode,
    theme: currentTheme,
    staleSummary: staleSummaryText,
    staleItems: getStaleItems,
    refreshLiveNow: refreshLiveNow,
    fetchJson: fetchJson,
    invalidateJsonCache: invalidateJsonCache,
    extractEarningsEvents: extractEarningsEvents,
    enrichKlineEvents: enrichKlineEvents,
    parseZhMoney: parseZhMoney,
    computeValuationInsights: computeValuationInsights,
    moduleValuation: moduleValuation,
    compareChartSvg: compareChartSvg,
    financeChartSvg: financeChartSvg
  };

  // ---------------------------------------------------------------- boot
  function registerSw() {
    if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
      navigator.serviceWorker.register("./sw.js").catch(function () {});
    }
  }

  function boot() {
    registerSw();
    loadLayout();
    loadTabs();
    loadPriceMode();
    applyTheme(currentTheme(), false);
    bindEvents();
    Promise.all([
      fetchJson("data/stocks.json"),
      fetchJson("data/config.json").catch(function () { return null; })
    ]).then(function (res) {
      state.data = res[0];
      state.config = res[1];
      state.stocks = buildStocks();
      if (window.StockDashHooks && window.StockDashHooks.restoreView) window.StockDashHooks.restoreView();
      state.stocks = buildStocks();
      if (state.pendingHashStock && !findStock(state.pendingHashStock) && window.StockDashHooks && window.StockDashHooks.ensurePreviewFor) {
        window.StockDashHooks.ensurePreviewFor(state.pendingHashStock);
        state.stocks = buildStocks();
      }
      if (state.pendingHashStock && findStock(state.pendingHashStock)) { state.view = state.pendingHashStock; state.lastStock = state.pendingHashStock; }
      state.pendingHashStock = null;
      if (state.view && state.view !== "TODAY" && state.view !== "ALL" && state.view !== "MACRO" && !state.lastStock) state.lastStock = state.view;
      if (state.view !== "TODAY" && state.view !== "ALL" && state.view !== "MACRO" && state.view && !findStock(state.view)) state.view = state.stocks.length ? state.stocks[0].ticker : "ALL";
      window.addEventListener("hashchange", function () {
        if (writingHash) return;
        var o = parseHash();
        if (!o) return;
        applyTabState(o);
        navPush = false;
        if (o.stock && !findStock(o.stock) && window.StockDashHooks && window.StockDashHooks.ensurePreviewFor) {
          // 通过「前进/后退」回到一只未加自选的预览股票时，重新以预览方式打开
          window.StockDashHooks.ensurePreviewFor(o.stock);
          state.stocks = buildStocks();
        }
        if (o.stock && findStock(o.stock)) { state.view = o.stock; state.lastStock = o.stock; state.tab = "stocks"; }
        else if (o.tab === "stocks" && (state.view === "TODAY" || state.view === "ALL" || state.view === "MACRO")) state.view = state.lastStock || state.view;
        render();
      });
      renderUpdatedBadge();
      checkStaleSources();
      render();
    }).catch(function (err) {
      $("#updated-badge").textContent = "数据加载失败";
      $("#app").innerHTML = '<div class="error"><b>无法加载数据文件</b><p class="secondary">请确认通过网页地址（如 GitHub Pages 或本地服务器）访问，而不是直接双击打开文件。<br>错误信息：' + esc(err.message) + "</p></div>";
    });
  }

  // 汇总提示：任一宏观 / 行情 / 财报数据文件 stale: true 时，在顶栏与刷新中心标明「沿用缓存」，不把缓存说成最新
  var STALE_SOURCES = [
    { file: "data/cpi.json", key: "cpi", name: "CPI", scope: "cpi" },
    { file: "data/fomc.json", key: "fomc", name: "FOMC", scope: "fomc" },
    { file: "data/nfp.json", key: "nfp", name: "非农", scope: "nfp" },
    { file: "data/pce.json", key: "pce", name: "PCE", scope: "pce" },
    { file: "data/earnings_archive.json", key: "earnings_archive", name: "财报档案", scope: "all" }
  ];
  state.staleNames = [];
  state.staleItems = [];
  state.staleChecked = false;
  function getStaleItems() {
    var out = [], seen = {};
    if (state.data && (state.data.stale || (state.data.stocks || []).some(function (x) { return x && x.stale; }))) {
      out.push({ key: "stocks", name: "行情", scope: "quick" });
      seen.stocks = true;
    }
    (state.staleItems || []).forEach(function (it) {
      if (it && !seen[it.key]) { out.push(it); seen[it.key] = true; }
    });
    return out;
  }
  function staleSummaryText() {
    var items = getStaleItems();
    return items.length ? items.map(function (it) { return it.name; }).join("、") + " 沿用缓存（非最新）" : "";
  }
  function renderUpdatedBadge() {
    var badge = $("#updated-badge");
    if (!badge || !state.data) return;
    var fullTxt = fmtUpdated(state.data.updatedAt) + " · 各市场最新已收盘" + (state.data.stale ? "（部分缓存）" : "");
    var shortTxt = fmtUpdatedShort(state.data.updatedAt) + " · 最新收盘" + (state.data.stale ? "（缓存）" : "");
    var sum = staleSummaryText();
    badge.textContent = "";
    var spFull = document.createElement("span");
    spFull.className = "badge-full";
    spFull.textContent = fullTxt;
    var spShort = document.createElement("span");
    spShort.className = "badge-short";
    spShort.textContent = shortTxt;
    badge.appendChild(spFull);
    badge.appendChild(spShort);
    if (sum) {
      var sp = document.createElement("span");
      sp.className = "badge-stale";
      sp.textContent = " · " + sum;
      badge.appendChild(sp);
      badge.title = fullTxt + " · " + sum + "：对应数据文件最近一次后台更新失败，当前展示的是上一次缓存，详情见各模块页面。";
    } else {
      badge.title = fullTxt;
    }
  }
  function checkStaleSources() {
    // [FIX-B5] 原先首屏为读 stale 标志会强拉 ~487KB 的 5 份完整 JSON 后丢弃；
    // 优先读轻量汇总 data/status.json（<1KB），仅当文件缺失或格式异常时才回退逐个拉取
    fetchJson("data/status.json").then(function (st) {
      if (!st || typeof st !== "object" || !st.sources || typeof st.sources !== "object") throw new Error("invalid status.json");
      var items = [];
      STALE_SOURCES.forEach(function (src) {
        var info = st.sources[src.key];
        if (info && info.stale === true) items.push({ key: src.key, name: src.name, scope: src.scope });
      });
      return items;
    }).catch(function () {
      return Promise.all(STALE_SOURCES.map(function (src) {
        return fetchJson(src.file).then(function (d) { return d && d.stale === true ? { key: src.key, name: src.name, scope: src.scope } : null; }, function () { return null; });
      })).then(function (items) { return items.filter(Boolean); });
    }).then(function (items) {
      state.staleItems = items;
      state.staleNames = items.map(function (x) { return x.name; });
      state.staleChecked = true;
      renderUpdatedBadge();
      try { document.dispatchEvent(new CustomEvent("stockdash:stalechecked")); } catch (e) {}
    });
  }
  function refreshLiveNow() {
    var t0 = Date.now();
    var ts = String(t0);
    invalidateJsonCache("data/stocks.json");
    invalidateJsonCache("data/status.json");
    var seenTk = {}, allTickers = [];
    function addTk(tk) {
      var u = String(tk || "").trim().toUpperCase();
      if (!u || seenTk[u]) return;
      seenTk[u] = true;
      allTickers.push(u);
    }
    ((state.data && state.data.stocks) || []).forEach(function (s) { if (s && s.ticker) addTk(s.ticker); });
    (state.stocks || []).forEach(function (s) { if (s && s.ticker && !s.preview) addTk(s.ticker); });
    if (window.StockPortfolio && typeof window.StockPortfolio.getAll === "function") {
      Object.keys(window.StockPortfolio.getAll() || {}).forEach(addTk);
    }
    var pBase = window.StockLiveQuotes && typeof window.StockLiveQuotes.refresh === "function" && allTickers.length
      ? Promise.resolve(window.StockLiveQuotes.refresh(allTickers)).catch(function () {})
      : Promise.resolve();
    var pDyn = window.StockDashHooks && typeof window.StockDashHooks.refreshLiveNow === "function"
      ? Promise.resolve(window.StockDashHooks.refreshLiveNow()).catch(function () { return { count: 0 }; })
      : Promise.resolve({ count: 0 });
    var pSnap = fetch("data/stocks.json?_t=" + ts, { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }).then(function (d) {
      if (d && Array.isArray(d.stocks)) {
        state.data = d;
        state.stocks = buildStocks();
        renderUpdatedBadge();
      }
      return true;
    }).catch(function () { return false; });
    return Promise.all([pBase, pDyn, pSnap]).then(function (res) {
      var dynCount = (res[1] && res[1].count) || 0;
      var lqLive = window.StockLiveQuotes && typeof window.StockLiveQuotes.statusOf === "function"
        ? window.StockLiveQuotes.statusOf(allTickers).live.length
        : 0;
      checkStaleSources();
      render();
      return {
        ok: true,
        snapOk: !!res[2],
        liveCount: Math.max(lqLive, dynCount),
        updatedAt: (state.data && state.data.updatedAt) || "",
        ms: Date.now() - t0
      };
    });
  }

  // 宏观子 Tab 局部刷新完成后，重新核对缓存提示
  // detail: { scope, stale }，只用刚重新加载的这个文件更新提示，不再重新请求其他宏观文件
  document.addEventListener("stockdash:macroreloaded", function (ev) {
    var d = ev && ev.detail;
    var src = d && STALE_SOURCES.filter(function (x) { return x.file === "data/" + d.scope + ".json"; })[0];
    if (!src || !state.staleChecked) { checkStaleSources(); return; }
    var items = (state.staleItems || []).filter(function (x) { return x.key !== src.key; });
    if (d.stale === true) items.push({ key: src.key, name: src.name, scope: src.scope });
    state.staleItems = items;
    state.staleNames = items.map(function (x) { return x.name; });
    renderUpdatedBadge();
    try { document.dispatchEvent(new CustomEvent("stockdash:stalechecked")); } catch (e) {}
  });

  // 等 search.js 注册完成后再启动，保证刷新后能恢复上次查看的搜索股票
  function start() { setTimeout(boot, 0); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
