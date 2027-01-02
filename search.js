/* 股票搜索 + 搜索到的美股/港股动态视图。依赖 app.js 暴露的 window.StockDash。数据：
 *  - data/universe.json：NASDAQ Trader + 港交所证券名单（GitHub Actions 定期刷新）
 *  - 腾讯证券公开行情接口（HTTPS，允许跨域）：qt.gtimg.cn 报价；web.ifzq.gtimg.cn K 线
 *  - 美股另嵌入 TradingView 免费组件（报价、K 线、财务、公司资料、新闻）
 * 港股在 TradingView 免费嵌入组件中不可用（实测显示 “isn't available here”），因此港股使用腾讯行情原生绘制。
 */
(function () {
  "use strict";
  var SD = window.StockDash;
  if (!SD) return;
  var state = SD.state;
  var esc = SD.esc, isNum = SD.isNum;
  var safeUrl = SD.safeUrl || function (u) { return /^https?:\/\//i.test(u || "") ? u : "#"; };
  var LS_PINS = "stockdash.pins.v1";
  var LS_ADHOC = "stockdash.adhoc.v1";
  var LS_RECENT = "stockdash.recentSearch.v1";

  var U = { loaded: false, loading: null, rows: [], t2s: {}, aliases: {}, counts: { US: 0, HK: 0, CN: 0 }, updatedAt: null, error: null };
  var pins = [];
  var adhoc = null;          // 当前打开但未加入自选的搜索股票
  var quotes = {};           // gtSymbol -> quote
  var klines = {};           // gtSymbol|period -> bars
  var search = { q: "", market: "ALL", results: [], active: -1, open: false };
  var dynSeq = 0;

  function $(s, r) { return (r || document).querySelector(s); }
  function lsGet(k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  function inferMarketFromSym(sym) {
    var s = String(sym || "").toUpperCase();
    if (/\.HK$/.test(s)) return "HK";
    if (/\.(SS|SZ|BJ)$/.test(s)) return "CN";
    if (/\.K[SQ]$/.test(s)) return "KR";
    return "US";
  }
  function cnExLabel(ex, sym) {
    var e = String(ex || "").toUpperCase();
    var s = String(sym || "").toUpperCase();
    if (e === "SSE" || /\.SS$/.test(s)) return "上交所";
    if (e === "SZSE" || /\.SZ$/.test(s)) return "深交所";
    if (e === "BSE" || /\.BJ$/.test(s)) return "北交所";
    return "沪深京";
  }

  // ------------------------------------------------------------ universe
  function loadUniverse() {
    if (U.loaded) return Promise.resolve(U);
    if (U.loading) return U.loading;
    U.error = null;
    U.loading = (SD.fetchJson ? SD.fetchJson("data/universe.json") : fetch("data/universe.json", { cache: "no-cache" }).then(function (r) {
      if (!r.ok) throw new Error("universe HTTP " + r.status);
      return r.json();
    })).then(function (d) {
      var t = d.t2s || "";
      for (var i = 0; i + 1 < t.length; i += 2) U.t2s[t[i]] = t[i + 1];
      U.aliases = d.aliases || {};
      var dc = d.counts || {};
      U.counts = { US: dc.US || 0, HK: dc.HK || 0, CN: dc.CN || 0 };
      U.updatedAt = d.updatedAt;
      U.rows = (d.rows || []).map(function (r, idx) {
        var sym = r[0], market = r[4];
        var code = market === "HK" ? sym.replace(/\.HK$/, "") : market === "CN" ? sym.replace(/\.(SS|SZ|BJ)$/i, "") : sym;
        var row = {
          symbol: sym, zh: r[1] || "", en: r[2] || "", ex: r[3] || "", market: market,
          code: code, codeNum: market === "HK" ? String(parseInt(code, 10)) : "",
          symN: norm(sym), enN: norm(r[2] || ""), zhN: norm(r[1] || ""), idx: idx
        };
        row.alias = (U.aliases[sym] || []).map(norm);
        return row;
      });
      U.bySymbol = {};
      U.rows.forEach(function (r) { U.bySymbol[r.symbol] = r; });
      U.loaded = true;
      return U;
    }).catch(function (e) {
      U.error = e.message;
      U.loading = null;
      throw e;
    });
    return U.loading;
  }
  function t2s(s) {
    var out = "";
    for (var i = 0; i < s.length; i++) out += U.t2s[s[i]] || s[i];
    return out;
  }
  function norm(s) {
    s = String(s || "");
    // 全角 -> 半角
    s = s.replace(/[\uFF01-\uFF5E]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); });
    s = t2s(s).toUpperCase();
    return s.replace(/[\s\-‐－_.·,，()（）'’]/g, "");
  }

  // ------------------------------------------------------------ matching
  function codeForms(q) {
    // 输入若是港股代码（1~5位数字），返回去零后的数字形式；6位数字留给 A 股精确匹配
    var m = /^(\d{1,5})(HK)?$/.exec(q);
    if (!m) return null;
    return String(parseInt(m[1], 10));
  }
  function scoreRow(r, q, qCode) {
    var best = 0;
    if (r.market === "HK") {
      if (qCode !== null) {
        if (r.codeNum === qCode) return 1000;
        if (r.code.indexOf(q) === 0 || r.codeNum.indexOf(qCode) === 0) best = Math.max(best, 700 - r.code.length);
      }
    } else if (r.market === "CN") {
      if (r.code === q || r.symN === q) return 1000;
      if (r.code.indexOf(q) === 0) best = Math.max(best, 740 - r.code.length);
    } else {
      if (r.symN === q) return 1000;
      if (r.symN.indexOf(q) === 0) best = Math.max(best, 760 - r.symN.length);
    }
    if (r.zhN) {
      if (r.zhN === q) best = Math.max(best, 900);
      else if (r.zhN.indexOf(q) === 0) best = Math.max(best, 820 - r.zhN.length * 0.5);
      else if (r.zhN.indexOf(q) > 0) best = Math.max(best, 620 - r.zhN.indexOf(q) * 2 - r.zhN.length * 0.2);
    }
    for (var i = 0; i < r.alias.length; i++) {
      var a = r.alias[i];
      if (a === q) best = Math.max(best, 880);
      else if (a.indexOf(q) === 0) best = Math.max(best, 780);
    }
    if (r.enN) {
      if (r.enN === q) best = Math.max(best, 860);
      else if (r.enN.indexOf(q) === 0) best = Math.max(best, 740 - r.enN.length * 0.2);
      else {
        var p = r.enN.indexOf(q);
        if (p > 0) best = Math.max(best, 520 - p - r.enN.length * 0.1);
      }
    }
    if (r.market !== "HK" && r.market !== "CN" && q.length >= 2 && best < 500 && r.symN.indexOf(q) > 0) best = Math.max(best, 450);
    return best;
  }
  function popularity(r) {
    // 同分数时：有中文名（热门股）优先，其次代码短的优先
    return (r.zh && r.market === "US" ? 0 : 1) * 10 + (r.zhN ? r.zhN.length : r.enN.length * 0.3) + r.symbol.length * 0.1;
  }
  function runSearch(qRaw, market) {
    var q = norm(qRaw);
    if (!q) return [];
    var qCode = codeForms(q);
    var out = [];
    for (var i = 0; i < U.rows.length; i++) {
      var r = U.rows[i];
      if (market !== "ALL" && r.market !== market) continue;
      var sc = scoreRow(r, q, qCode);
      if (sc > 0) out.push([sc, r]);
    }
    out.sort(function (a, b) { return b[0] - a[0] || popularity(a[1]) - popularity(b[1]) || (a[1].symbol < b[1].symbol ? -1 : 1); });
    return out.slice(0, 30).map(function (x) { return x[1]; });
  }

  // ------------------------------------------------------------ pins
  function loadPins() {
    var p = lsGet(LS_PINS, []);
    pins = Array.isArray(p) ? p.filter(function (x) { return x && typeof x.symbol === "string"; }) : [];
    adhoc = lsGet(LS_ADHOC, null);
    if (adhoc && typeof adhoc.symbol !== "string") adhoc = null;
  }
  function savePins() { lsSet(LS_PINS, pins); }
  function isPinned(sym) {
    if (SD.watchlist && SD.watchlist.isInWatchlist) return SD.watchlist.isInWatchlist(sym);
    return pins.some(function (p) { return p.symbol === sym; });
  }
  function trackedFor(row) {
    // 是否属于看板追踪股票（有本地整理数据，即使曾从自选移除也能检索并重新加入）
    var map = SD.baseStockMap ? SD.baseStockMap() : null;
    if (map) {
      if (map[row.symbol]) return map[row.symbol];
      if (row.market === "US") {
        var keys = Object.keys(map);
        for (var k = 0; k < keys.length; k++) {
          if (String(keys[k]).toUpperCase() === row.symbol) return map[keys[k]];
        }
      }
      return null;
    }
    for (var i = 0; i < state.stocks.length; i++) {
      var s = state.stocks[i];
      if (s.dynamic) continue;
      if (s.ticker === row.symbol) return s;
      if (row.market === "US" && String(s.ticker).toUpperCase() === row.symbol) return s;
    }
    return null;
  }
  function metaFromRow(r) {
    return { symbol: r.symbol, zh: r.zh, en: r.en, ex: r.ex, market: r.market };
  }
  function dynStock(meta) {
    var mk = meta.market || inferMarketFromSym(meta.symbol);
    var hk = mk === "HK";
    var cn = mk === "CN" || /\.(SS|SZ|BJ)$/i.test(meta.symbol || "");
    var kr = mk === "KR" || /\.K[SQ]$/i.test(meta.symbol || "");
    var name = meta.zh || meta.en || meta.symbol;
    // [FIX-H3] 原先 meta.ex 为空时拼出 tvSymbol: ":MSFT" 导致 TradingView 全部组件报错，且非默认韩股被误判为美股 USD
    var ex = String(meta.ex || "").trim();
    var cnCode = cn ? String(meta.symbol || "").replace(/\.(SS|SZ|BJ)$/i, "") : "";
    var cnEx = cn ? (ex || (/\.SS$/i.test(meta.symbol) ? "SSE" : /\.BJ$/i.test(meta.symbol) ? "BSE" : "SZSE")) : "";
    var tvSym = hk
      ? "HKEX:" + String(parseInt(meta.symbol, 10))
      : cn
        ? cnEx + ":" + cnCode
        : kr
          ? "KRX:" + String(meta.symbol || "").replace(/\.K[SQ]$/i, "")
          : (ex ? (ex === "AMEX" ? "AMEX:" : ex + ":") + meta.symbol : meta.symbol);
    return {
      ticker: meta.symbol, dynamic: true, meta: Object.assign({}, meta, { market: cn ? "CN" : kr ? "KR" : hk ? "HK" : "US", ex: cn ? cnEx : ex }),
      name: name, nameEn: cn ? "" : meta.en,
      currency: hk ? "HKD" : cn ? "CNY" : kr ? "KRW" : "USD",
      market: cn ? "CN" : kr ? "KR" : hk ? "HK" : "US",
      exchange: hk ? "HKEX（港交所）" : cn ? ("A股 " + cnExLabel(cnEx, meta.symbol)) : kr ? "KRX（韩国交易所）" : (ex ? "美股 " + ex : "美股"),
      tvSymbol: tvSym
    };
  }
  function gtSymbol(meta) {
    var sym = String((meta && meta.symbol) || "").toUpperCase();
    var mk = (meta && meta.market) || inferMarketFromSym(sym);
    if (mk === "HK") {
      var c = sym.replace(/\.HK$/, "");
      while (c.length < 5) c = "0" + c;
      return "hk" + c;
    }
    if (mk === "CN" || /\.(SS|SZ|BJ)$/.test(sym)) {
      if (/\.SS$/.test(sym)) return "sh" + sym.replace(/\.SS$/, "");
      if (/\.SZ$/.test(sym)) return "sz" + sym.replace(/\.SZ$/, "");
      if (/\.BJ$/.test(sym)) return "bj" + sym.replace(/\.BJ$/, "");
      var code6 = sym.replace(/\D/g, "");
      var pfx = (meta && meta.ex === "SSE") || /^6/.test(code6) ? "sh" : ((meta && meta.ex === "BSE") || /^[489]/.test(code6) ? "bj" : "sz");
      return pfx + code6;
    }
    if (mk === "KR" || /\.K[SQ]$/.test(sym) || mk === "OTHER") {
      return null;
    }
    return "us" + sym;
  }

  window.StockDashHooks.makeDynStock = dynStock;
  window.StockDashHooks.previewStock = function () {
    if (adhoc && !isPinned(adhoc.symbol)) {
      if (adhoc.base) {
        // 被移出自选的默认追踪股票：使用本地整理的完整数据作为预览
        var bm = SD.baseStockMap ? SD.baseStockMap() : {};
        if (bm[adhoc.symbol]) {
          var bs = Object.assign({}, bm[adhoc.symbol]);
          bs.basePreview = true;
          return bs;
        }
        return null;
      }
      return dynStock(adhoc);
    }
    return null;
  };
  // 供持仓面板 / 日历等入口打开一只不在自选中的股票：复用搜索预览机制（不自动加入自选）
  // [FIX-H3] 支持传入可选 ex（交易所），并优先从已加载的 universe.bySymbol 补全交易所与中英文名称，避免生成 ":TICKER" 畸形代码
  window.StockDashHooks.openPreview = function (ticker, name, ex) {
    var sym = String(ticker || "").trim();
    if (!sym) return false;
    if (SD.markNav) SD.markNav();
    if (!isPinned(sym)) {
      var bm = SD.baseStockMap ? SD.baseStockMap() : {};
      if (bm[sym]) {
        adhoc = { symbol: sym, zh: bm[sym].name || sym, en: bm[sym].nameEn || "", ex: "", market: inferMarketFromSym(sym), base: true };
      } else {
        var custom = SD.watchlist && SD.watchlist.getCustom ? SD.watchlist.getCustom() : {};
        var uHit = U.bySymbol && (U.bySymbol[sym] || U.bySymbol[sym.toUpperCase()]);
        if (custom && custom[sym]) adhoc = custom[sym];
        else if (uHit) adhoc = { symbol: uHit.symbol, zh: uHit.zh || name || uHit.symbol, en: uHit.en || "", ex: uHit.ex || String(ex || ""), market: uHit.market || inferMarketFromSym(uHit.symbol) };
        else adhoc = { symbol: sym, zh: name || sym, en: "", ex: String(ex || ""), market: inferMarketFromSym(sym) };
      }
      lsSet(LS_ADHOC, adhoc);
      rememberPreview(adhoc);
    }
    state.view = sym;
    state.tab = "stocks";
    state.lastStock = sym;
    SD.saveLayout();
    SD.render();
    window.scrollTo({ top: 0, behavior: "auto" });
    return true;
  };
  var LS_PREVIEW_CACHE = "stockdash.previewCache.v1";
  function rememberPreview(meta) {
    if (!meta || !meta.symbol) return;
    var c = lsGet(LS_PREVIEW_CACHE, {});
    if (!c || typeof c !== "object") c = {};
    c[meta.symbol] = meta;
    var keys = Object.keys(c);
    while (keys.length > 12) delete c[keys.shift()];
    lsSet(LS_PREVIEW_CACHE, c);
  }
  // 浏览器前进/后退或冷启动深链打开未自选预览股票时，优先查本地缓存，缺失时立即构建预览并在加载 universe 后补全名称与交易所
  window.StockDashHooks.ensurePreviewFor = function (sym) {
    sym = String(sym || "").trim().toUpperCase();
    if (!sym || !/^[A-Z0-9][A-Z0-9.\-]{0,11}$/.test(sym) || isPinned(sym)) return;
    if (adhoc && adhoc.symbol === sym) return;
    var bm = SD.baseStockMap ? SD.baseStockMap() : {};
    if (bm[sym]) {
      adhoc = { symbol: sym, zh: bm[sym].name || sym, en: bm[sym].nameEn || "", ex: "", market: inferMarketFromSym(sym), base: true };
    } else if (U.loaded && U.bySymbol[sym]) {
      adhoc = metaFromRow(U.bySymbol[sym]);
      rememberPreview(adhoc);
    } else {
      var c = lsGet(LS_PREVIEW_CACHE, {});
      if (c && c[sym] && typeof c[sym] === "object") {
        adhoc = c[sym];
      } else {
        adhoc = { symbol: sym, zh: sym, en: "", ex: "", market: inferMarketFromSym(sym) };
        loadUniverse().then(function () {
          var row = U.bySymbol[sym];
          if (!row) return;
          var enriched = metaFromRow(row);
          rememberPreview(enriched);
          if (adhoc && adhoc.symbol === sym) {
            adhoc = enriched;
            lsSet(LS_ADHOC, adhoc);
            if (state.view === sym && (!state.tab || state.tab === "stocks")) SD.render();
          }
        }).catch(function () {});
      }
    }
    lsSet(LS_ADHOC, adhoc);
  };
  window.StockDashHooks.extraStocks = function () {
    var list = pins.map(dynStock);
    if (adhoc && !isPinned(adhoc.symbol) && !list.some(function (s) { return s.ticker === adhoc.symbol; })) list.push(adhoc && dynStock(adhoc));
    return list;
  };
  window.StockDashHooks.focusSearch = function () {
    if (!input) return;
    input.focus();
    try { input.scrollIntoView({ behavior: "smooth", block: "center" }); } catch (e) {}
    openDrop();
  };
  SD.isPinned = isPinned;

  // ------------------------------------------------------------ Tencent quotes / klines
  var NET_TIMEOUT_MS = 10000;
  var KLINE_TTL_MS = 5 * 60 * 1000;
  var QUOTE_TTL_MS = 60 * 1000;
  var KLINE_FAIL_COOLDOWN_MS = 30 * 1000;
  var klinesAt = {};
  var klineFailAt = {};
  function fetchWithTimeout(url, opts, timeoutMs, parseBody) {
    if (typeof opts === "function") {
      parseBody = opts;
      opts = {};
    } else if (typeof timeoutMs === "function") {
      parseBody = timeoutMs;
      timeoutMs = undefined;
    }
    var ms = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : NET_TIMEOUT_MS;
    if (typeof opts === "number") {
      if (opts > 0) ms = opts;
      opts = {};
    } else {
      opts = Object.assign({}, opts || {});
    }
    var ctrl = typeof AbortController === "function" ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, ms) : null;
    if (ctrl) opts.signal = ctrl.signal;
    function clear() { if (timer) { clearTimeout(timer); timer = null; } }
    var p = fetch(url, opts);
    if (typeof parseBody === "function") {
      p = p.then(parseBody);
    }
    return p.then(function (v) { clear(); return v; }, function (e) { clear(); throw e; });
  }
  function fetchGbk(url) {
    return fetchWithTimeout(url, { cache: "no-store" }, NET_TIMEOUT_MS, function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.arrayBuffer();
    }).then(function (b) { return new TextDecoder("gbk").decode(b); });
  }
  function num(v) { var n = parseFloat(v); return isFinite(n) ? n : null; }
  function normQuoteTime(raw) {
    var s = String(raw || "").trim();
    if (/^\d{14}$/.test(s)) {
      return s.slice(0, 4) + "-" + s.slice(4, 6) + "-" + s.slice(6, 8) + " " + s.slice(8, 10) + ":" + s.slice(10, 12) + ":" + s.slice(12, 14);
    }
    return s;
  }
  function parseQuotes(text) {
    var res = {};
    text.split(";").forEach(function (line) {
      var m = /v_([^=]+)="([^"]*)"/.exec(line);
      if (!m) return;
      var key = m[1], f = m[2].split("~");
      if (f.length < 35 || !f[3]) { res[key] = null; return; }
      var price = num(f[3]);
      if (price === null || price <= 0) { res[key] = null; return; }
      var hk = key.indexOf("hk") === 0;
      var cn = /^(sh|sz|bj)/.test(key);
      var q = {
        key: key, name: f[1], price: price, prevClose: num(f[4]), open: num(f[5]), volume: num(f[6]),
        time: normQuoteTime(f[30]), change: num(f[31]), pct: num(f[32]), high: num(f[33]), low: num(f[34]),
        hi52: cn ? null : num(f[48]), lo52: cn ? null : num(f[49])
      };
      if (cn) {
        q.currency = "CNY";
        q.turnoverWan = num(f[37]); // A 股成交额单位为万元
        q.turnoverRate = num(f[38]);
        q.pe = num(f[39]);
        q.amplitude = num(f[43]);
        q.floatMcap = num(f[44]);
        q.mcap = num(f[45]);
        q.pb = num(f[46]);
        q.limitUp = num(f[47]);
        q.limitDown = num(f[48]);
        q.suffix = f[2];
      } else if (hk) {
        q.currency = f[75] || "HKD";
        q.turnover = num(f[37]);
        q.pe = num(f[39]);
        // 腾讯港股字段：f[47] 为股息率(%)，f[58] 为市净率 PB
        q.pb = num(f[58]);
        q.amplitude = num(f[43]);
        q.mcap = num(f[45]); q.floatMcap = num(f[44]);
        q.lot = num(f[60]);
        q.suffix = f[2];
      } else {
        q.currency = f[35] || "USD";
        q.turnoverRate = num(f[38]);
        q.pe = num(f[39]);
        q.mcap = num(f[45]); q.floatMcap = num(f[44]);
        // 腾讯美股字段：f[47] 为每股收益 EPS，f[51] 为市净率 PB
        q.pb = num(f[51]);
        q.eps = num(f[47]);
        q.suffix = f[2]; // e.g. AAPL.OQ
      }
      if (q.mcap !== null && q.mcap <= 0) q.mcap = null;
      if (q.pe !== null && q.pe === 0) q.pe = null;
      res[key] = q;
    });
    return res;
  }
  var quotesAt = {};
  var quotesInflight = {};
  var klineInflight = {};
  function fetchQuotes(keys, opts) {
    opts = opts || {};
    var clean = [];
    (keys || []).forEach(function (k) {
      if (k && clean.indexOf(k) < 0) clean.push(k);
    });
    if (!clean.length) return Promise.resolve({});
    var now = Date.now();
    var cachedRes = {};
    var need = [];
    clean.forEach(function (k) {
      if (!opts.force && quotes[k] !== undefined && quotesAt[k] && (now - quotesAt[k] < QUOTE_TTL_MS)) {
        cachedRes[k] = quotes[k];
      } else {
        need.push(k);
      }
    });
    if (!need.length) return Promise.resolve(cachedRes);
    var batchKey = need.slice().sort().join(",");
    var p = quotesInflight[batchKey];
    if (!p) {
      p = fetchGbk("https://qt.gtimg.cn/q=" + need.join(",")).then(function (t) {
        delete quotesInflight[batchKey];
        var res = parseQuotes(t);
        var ts = Date.now();
        Object.keys(res).forEach(function (k) { quotes[k] = res[k]; quotesAt[k] = ts; });
        if (window.StockLiveQuotes && typeof window.StockLiveQuotes.seedFromTencent === "function") {
          window.StockLiveQuotes.seedFromTencent(res);
        }
        return res;
      }, function (err) {
        delete quotesInflight[batchKey];
        throw err;
      });
      quotesInflight[batchKey] = p;
    }
    return p.then(function (res) {
      return Object.keys(cachedRes).length ? Object.assign({}, cachedRes, res) : res;
    });
  }
  function parseBars(arr) {
    return (arr || []).map(function (b) {
      return { d: b[0], o: +b[1], c: +b[2], h: +b[3], l: +b[4], v: +b[5] };
    }).filter(function (b) { return isFinite(b.c) && b.c > 0; });
  }
  function fetchKline(meta, q, period) {
    period = period || "day";
    var key = gtSymbol(meta);
    if (!key || !meta || meta.market === "KR" || meta.market === "OTHER") {
      return Promise.reject(new Error("暂不支持该市场 K 线数据"));
    }
    var ck = key + "|" + period;
    // [FIX-B4] 原先 klines 会话内永不过期且 fetch 无超时；补齐 5 分钟 TTL 与 10 秒超时
    if (klines[ck] && klinesAt[ck] && (Date.now() - klinesAt[ck] < KLINE_TTL_MS)) return Promise.resolve(klines[ck]);
    if (klineInflight[ck]) return klineInflight[ck];
    var suf = q && q.suffix && /\./.test(q.suffix) ? q.suffix : (meta.market === "US" ? meta.symbol + (meta.ex === "NYSE" ? ".N" : meta.ex === "AMEX" ? ".AM" : ".OQ") : "");
    var n = period === "day" ? 320 : 160;
    var urls;
    if (meta.market === "HK") {
      urls = ["https://web.ifzq.gtimg.cn/appstock/app/hkfqkline/get?param=" + key + "," + period + ",,," + n + ",qfq"];
    } else if (meta.market === "CN") {
      urls = [
        "https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get?param=" + key + "," + period + ",,," + n + ",qfq",
        "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=" + key + "," + period + ",,," + n + ",qfq"
      ];
    } else {
      urls = ["https://web.ifzq.gtimg.cn/appstock/app/usfqkline/get?param=us" + suf + "," + period + ",,," + n + ",qfq"];
    }
    var idx = 0;
    function tryNext(lastErr) {
      if (idx >= urls.length) return Promise.reject(lastErr || new Error("无 K 线数据"));
      var url = urls[idx++];
      return fetchWithTimeout(url, { cache: "no-store" }, NET_TIMEOUT_MS, function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      }).then(function (d) {
        var data = d && d.data ? d.data[Object.keys(d.data)[0]] : null;
        if (!data) throw new Error("无 K 线数据");
        var arr = data["qfq" + period] || data[period] || data.qfqday || data.day;
        var bars = parseBars(arr);
        if (!bars.length) throw new Error("无 K 线数据");
        klines[ck] = bars;
        klinesAt[ck] = Date.now();
        delete klineFailAt[ck];
        return bars;
      }).catch(function (err) {
        if (idx < urls.length) return tryNext(err);
        throw err;
      });
    }
    var req;
    if (window.StockKline && typeof window.StockKline.load === "function") {
      req = window.StockKline.load({
        ticker: meta.symbol, market: meta.market, ex: meta.ex, currency: meta.currency,
        name: meta.name, usDirectSuffix: suf
      }, period).then(function (res) {
        var bars = res && Array.isArray(res.bars) ? res.bars : [];
        if (!bars.length) return tryNext();
        klines[ck] = bars;
        klinesAt[ck] = Date.now();
        delete klineFailAt[ck];
        return bars;
      }, function () {
        return tryNext();
      });
    } else {
      req = tryNext();
    }
    klineInflight[ck] = req.then(function (bars) {
      delete klineInflight[ck];
      return bars;
    }, function (err) {
      delete klineInflight[ck];
      throw err;
    });
    return klineInflight[ck];
  }

  // ------------------------------------------------------------ formatting
  function curPrefix(cur) { return cur === "HKD" ? "HK$" : cur === "CNY" ? "CN¥" : cur === "KRW" ? "₩" : "$"; }
  function px(v, cur) {
    if (!isNum(v)) return "—";
    return curPrefix(cur) + v.toFixed(v < 1 ? 3 : 2);
  }
  function pctStr(v) {
    if (!isNum(v)) return "—";
    return (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(2) + "%";
  }
  function cls(v) { return !isNum(v) || v === 0 ? "" : v > 0 ? "up" : "down"; }
  function bigYi(v, cur) {
    // 腾讯返回单位：亿
    if (!isNum(v) || v <= 0) return "—";
    var unit = cur === "HKD" ? "港元" : cur === "CNY" ? "人民币" : "美元";
    if (v >= 10000) return (v / 10000).toFixed(2) + " 万亿" + unit;
    return v.toFixed(v >= 100 ? 0 : 1) + " 亿" + unit;
  }
  function bigVol(v) {
    if (!isNum(v)) return "—";
    if (v >= 1e8) return (v / 1e8).toFixed(2) + " 亿";
    if (v >= 1e4) return (v / 1e4).toFixed(1) + " 万";
    return String(Math.round(v));
  }
  function bigTurnoverWan(v) {
    if (!isNum(v) || v < 0) return "—";
    if (v >= 10000) return (v / 10000).toFixed(2) + " 亿元";
    return v.toFixed(v >= 100 ? 0 : 1) + " 万元";
  }
  function chgStr(v, cur) {
    if (!isNum(v)) return "";
    return (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(2);
  }

  // ------------------------------------------------------------ search UI
  var input, drop, wrap;
  function marketBadge(r) {
    if (r.market === "HK") return '<span class="mk mk-hk">港股 HKEX</span>';
    if (r.market === "CN") return '<span class="mk mk-cn">A股 ' + esc(cnExLabel(r.ex, r.symbol)) + "</span>";
    return '<span class="mk mk-us">美股 ' + esc(r.ex) + "</span>";
  }
  function renderDropdown() {
    if (!drop) return;
    if (!search.open) {
      drop.hidden = true;
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
      return;
    }
    drop.hidden = false;
    input.setAttribute("aria-expanded", "true");
    var countText = "";
    if (U.loaded) {
      countText = "美股 " + U.counts.US.toLocaleString("en-US") + " · 港股 " + U.counts.HK.toLocaleString("en-US");
      if (U.counts.CN) countText += " · A 股 " + U.counts.CN.toLocaleString("en-US");
    }
    var h = '<div class="sd-filters" role="group" aria-label="市场筛选">' + [["ALL", "全部"], ["US", "美股"], ["HK", "港股"], ["CN", "A 股"]].map(function (o) {
      return '<button type="button" data-sd-market="' + o[0] + '" aria-pressed="' + (search.market === o[0]) + '">' + o[1] + "</button>";
    }).join("") + '<span class="sd-count muted small">' + countText + "</span></div>";
    if (U.error) {
      search.active = -1;
      h += '<div class="sd-empty">股票名单加载失败（' + esc(U.error) + "）。请检查网络后重试。</div>";
    } else if (!U.loaded) {
      search.active = -1;
      h += '<div class="sd-empty">正在加载美股 / 港股 / A 股搜索名单…</div>';
    } else if (!search.q.trim()) {
      var recent = lsGet(LS_RECENT, []);
      var recRows = (Array.isArray(recent) ? recent : []).map(function (s) { return U.bySymbol[s]; }).filter(function (r) {
        return r && (search.market === "ALL" || r.market === search.market);
      });
      if (recRows.length) {
        if (search.active >= recRows.length) search.active = 0;
        h += '<div class="sd-sec muted small">最近查看</div><div id="sd-listbox" role="listbox" aria-label="搜索结果">' + recRows.map(function (r, i) { return resultHtml(r, i); }).join("") + "</div>";
        search.results = recRows;
      } else {
        search.active = -1;
        h += '<div class="sd-empty">输入股票代码、中文名、拼音或英文名，例如 <b>AAPL</b>、<b>0700</b>、<b>腾讯</b>、<b>600519</b>、<b>茅台</b>。<br>支持简体 / 繁体中文与拼音首字母，共收录美股 ' + U.counts.US.toLocaleString("en-US") + " 只、港股 " + U.counts.HK.toLocaleString("en-US") + " 只" + (U.counts.CN ? "、A 股 " + U.counts.CN.toLocaleString("en-US") + " 只" : "") + "。</div>";
        search.results = [];
      }
    } else if (!search.results.length) {
      search.active = -1;
      h += '<div class="sd-empty">没有找到与 “' + esc(search.q) + '” 匹配的' + (search.market === "US" ? "美股" : search.market === "HK" ? "港股" : search.market === "CN" ? "A 股" : "股票") + "。</div>";
    } else {
      h += '<div id="sd-listbox" role="listbox" aria-label="搜索结果">' + search.results.map(function (r, i) { return resultHtml(r, i); }).join("") + "</div>";
    }
    h += '<div class="sd-foot muted small"><span>↑↓ 选择 · Enter 打开 · Esc 关闭</span><span>名单来源：NASDAQ Trader / 港交所 / 巨潮资讯</span></div>';
    drop.innerHTML = h;
    if (search.active >= 0 && search.active < search.results.length) {
      input.setAttribute("aria-activedescendant", "sd-opt-" + search.active);
    } else {
      input.removeAttribute("aria-activedescendant");
    }
    var act = drop.querySelector(".sd-item.active");
    if (act && act.scrollIntoView) act.scrollIntoView({ block: "nearest" });
  }
  function resultHtml(r, i) {
    var tr = trackedFor(r);
    var tag = tr ? '<span class="sd-tag">看板追踪</span>' : isPinned(r.symbol) ? '<span class="sd-tag">已加自选</span>' : "";
    var primary = r.zh || r.en;
    var secondary = r.zh ? r.en : "";
    return '<div class="sd-item' + (i === search.active ? " active" : "") + '" role="option" id="sd-opt-' + i + '" data-sd-pick="' + i + '" aria-selected="' + (i === search.active) + '">' +
      '<span class="sd-sym">' + esc(r.symbol) + "</span>" +
      '<span class="sd-names"><span class="sd-zh">' + esc(primary) + "</span>" + (secondary ? '<span class="sd-en">' + esc(secondary) + "</span>" : "") + "</span>" +
      tag + marketBadge(r) + "</div>";
  }
  function updateResults() {
    if (!U.loaded) { renderDropdown(); return; }
    if (search.q.trim()) {
      search.results = runSearch(search.q, search.market);
      search.active = search.results.length ? 0 : -1;
    } else {
      search.active = -1;
    }
    renderDropdown();
  }
  function ensureUniverse() {
    if (U.loaded) return;
    var retry = !!U.error;
    loadUniverse().then(function () { if (search.open) updateResults(); }, function () { if (search.open) renderDropdown(); });
    // 上次加载失败后重新尝试：立即刷新下拉，显示「正在加载」而不是旧的失败提示
    if (retry && search.open) renderDropdown();
  }
  function openDrop() {
    search.open = true;
    renderDropdown();
    ensureUniverse();
  }
  function closeDrop() { search.open = false; search.active = -1; renderDropdown(); }

  function remember(sym) {
    var rec = lsGet(LS_RECENT, []);
    if (!Array.isArray(rec)) rec = [];
    rec = [sym].concat(rec.filter(function (s) { return s !== sym; })).slice(0, 8);
    lsSet(LS_RECENT, rec);
  }

  function pick(i) {
    var r = search.results[i];
    if (!r) return;
    closeDrop();
    input.value = "";
    search.q = "";
    input.blur();
    remember(r.symbol);
    if (SD.markNav) SD.markNav();
    var tr = trackedFor(r);
    if (tr) {
      // 默认追踪股票若已被用户移出自选，不自动加回：仅作为预览打开，由用户决定是否「+ 加入自选」
      if (!isPinned(tr.ticker)) {
        adhoc = { symbol: tr.ticker, zh: tr.name || tr.ticker, en: tr.nameEn || "", ex: "", market: inferMarketFromSym(tr.ticker), base: true };
        lsSet(LS_ADHOC, adhoc);
      }
      state.view = tr.ticker;
    } else {
      if (!isPinned(r.symbol)) { adhoc = metaFromRow(r); lsSet(LS_ADHOC, adhoc); }
      state.view = r.symbol;
    }
    if (adhoc && adhoc.symbol === state.view) rememberPreview(adhoc);
    if (state.tab) { state.tab = "stocks"; state.lastStock = state.view; }
    SD.saveLayout();
    SD.render();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function buildSearchDom() {
    var inner = $(".topbar-inner");
    if (!inner) return;
    wrap = document.createElement("div");
    wrap.className = "sd-search";
    wrap.innerHTML = '<div class="sd-box"><span class="sd-icon" aria-hidden="true">⌕</span>' +
      '<input id="sd-input" type="search" autocomplete="off" spellcheck="false" enterkeyhint="search" role="combobox" aria-expanded="false" aria-controls="sd-listbox" aria-autocomplete="list" placeholder="搜索美股 / 港股 / A 股：代码、中文名、拼音、英文名" aria-label="搜索美股、港股和 A 股">' +
      '<kbd class="sd-kbd" aria-hidden="true">/</kbd></div>' +
      '<div id="sd-drop" class="sd-drop" hidden></div>';
    var themeBtn = $("#theme-toggle");
    var anchor = themeBtn && themeBtn.parentNode !== inner && themeBtn.parentNode.parentNode === inner ? themeBtn.parentNode : themeBtn;
    inner.insertBefore(wrap, anchor);
    input = $("#sd-input");
    drop = $("#sd-drop");

    // 名单改为按需加载：仅在用户与搜索框交互（按下 / 聚焦 / 输入）时才下载 data/universe.json
    var inputTimer = null;
    var isComposing = false;
    function scheduleSearch() {
      search.q = input.value;
      if (!search.open) search.open = true;
      ensureUniverse();
      if (inputTimer) clearTimeout(inputTimer);
      if (!search.q.trim()) { updateResults(); return; }
      inputTimer = setTimeout(function () { inputTimer = null; updateResults(); }, 130);
    }
    input.addEventListener("pointerdown", function () { ensureUniverse(); });
    input.addEventListener("focus", openDrop);
    input.addEventListener("compositionstart", function () { isComposing = true; });
    input.addEventListener("compositionend", function () { isComposing = false; scheduleSearch(); });
    input.addEventListener("input", function () { if (!isComposing) scheduleSearch(); });
    input.addEventListener("keydown", function (e) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (!search.open) openDrop();
        var n = search.results.length;
        if (!n) return;
        search.active = e.key === "ArrowDown" ? (search.active + 1) % n : (search.active - 1 + n) % n;
        renderDropdown();
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (search.active >= 0) pick(search.active);
      } else if (e.key === "Escape") {
        e.preventDefault();
        closeDrop();
        input.blur();
      }
    });
    drop.addEventListener("mousedown", function (e) {
      // 防止点击下拉时输入框失焦导致下拉关闭
      if (!e.target.closest("input")) e.preventDefault();
    });
    drop.addEventListener("click", function (e) {
      var f = e.target.closest("[data-sd-market]");
      if (f) { search.market = f.getAttribute("data-sd-market"); updateResults(); input.focus(); return; }
      var it = e.target.closest("[data-sd-pick]");
      if (it) pick(Number(it.getAttribute("data-sd-pick")));
    });
    document.addEventListener("click", function (e) {
      // 点击市场筛选会重绘下拉内容，原目标节点已脱离 DOM，因此用 composedPath 判断
      var path = e.composedPath ? e.composedPath() : [];
      if (search.open && !wrap.contains(e.target) && path.indexOf(wrap) < 0) closeDrop();
    });
    document.addEventListener("keydown", function (e) {
      var ae = document.activeElement;
      var tag = (ae && ae.tagName) || "";
      if (
        e.key === "/"
        && tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT"
        && !(ae && ae.isContentEditable)
        && !document.querySelector(".earn-modal:not([hidden])")
        && !e.metaKey && !e.ctrlKey
      ) {
        e.preventDefault();
        input.focus();
        input.select();
      }
    });
  }

  // ------------------------------------------------------------ dynamic stock view
  function links(s) {
    var m = s.meta, hk = m.market === "HK", cn = m.market === "CN" || /\.(SS|SZ|BJ)$/i.test(m.symbol || ""), kr = m.market === "KR" || /\.K[SQ]$/i.test(m.symbol || "");
    var code5 = hk ? (function () { var c = m.symbol.replace(/\.HK$/, ""); while (c.length < 5) c = "0" + c; return c; })() : "";
    var cnCode = cn ? String(m.symbol || "").replace(/\.(SS|SZ|BJ)$/i, "") : "";
    var cnEx = cn ? (String(m.ex || "").trim() || (/\.SS$/i.test(m.symbol) ? "SSE" : /\.BJ$/i.test(m.symbol) ? "BSE" : "SZSE")) : "";
    var cnGt = cn ? gtSymbol(m) : "";
    var codeShort = hk ? String(parseInt(m.symbol, 10)) : (kr ? m.symbol.replace(/\.K[SQ]$/i, "") : cn ? cnCode : m.symbol);
    var ex = String(m.ex || "").trim();
    var tvPath = hk
      ? "HKEX-" + codeShort
      : cn
        ? cnEx + "-" + cnCode
        : kr
          ? "KRX-" + codeShort
          : (ex ? (ex === "AMEX" ? "AMEX" : ex) + "-" : "") + m.symbol.replace(".", "-");
    var L = [];
    if (cn) {
      L.push(["东方财富", "https://quote.eastmoney.com/" + cnGt + ".html"]);
      L.push(["雪球", "https://xueqiu.com/S/" + cnGt.toUpperCase()]);
      L.push(["巨潮资讯（官方公告）", "https://www.cninfo.com.cn/new/fulltextSearch?notautosubmit=&keyWord=" + encodeURIComponent(cnCode)]);
      L.push(["TradingView", "https://www.tradingview.com/symbols/" + tvPath + "/"]);
      L.push(["Google 新闻", "https://news.google.com/search?q=" + encodeURIComponent((m.zh || m.en || cnCode) + " " + cnCode) + "&hl=zh-CN"]);
    } else {
      // [FIX-H3] 原先 m.ex 为空时拼出 /symbols/-MSFT/ 失效链接；改用 tvPath 且补齐韩股 KRX 链接
      L.push(["TradingView", "https://www.tradingview.com/symbols/" + tvPath + "/"]);
      L.push(["Yahoo Finance", "https://finance.yahoo.com/quote/" + encodeURIComponent(hk ? (codeShort.length < 4 ? ("0000" + codeShort).slice(-4) : codeShort) + ".HK" : kr ? m.symbol : m.symbol.replace(".", "-")) + "/"]);
      if (!kr) L.push(["雪球", "https://xueqiu.com/S/" + (hk ? code5 : m.symbol)]);
      if (hk) {
        L.push(["东方财富", "https://quote.eastmoney.com/hk/" + code5 + ".html"]);
        L.push(["披露易（公司公告）", "https://www1.hkexnews.hk/search/titlesearch.xhtml?lang=zh"]);
        L.push(["富途牛牛", "https://www.futunn.com/stock/" + code5 + "-HK"]);
      } else if (!kr) {
        L.push(["东方财富", "https://quote.eastmoney.com/us/" + m.symbol + ".html"]);
        L.push(["SEC EDGAR 文件", "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&ticker=" + encodeURIComponent(m.symbol) + "&type=&dateb=&owner=include&count=40"]);
        L.push(["富途牛牛", "https://www.futunn.com/stock/" + m.symbol + "-US"]);
      }
      L.push(["Google 新闻", "https://news.google.com/search?q=" + encodeURIComponent((m.zh || m.en) + " " + m.symbol) + "&hl=zh-CN"]);
    }
    return '<div class="ext-links">' + L.map(function (x) {
      return '<a class="ext-link" href="' + esc(x[1]) + '" target="_blank" rel="noopener noreferrer">' + esc(x[0]) + " ↗</a>";
    }).join("") + "</div>";
  }

  function pinButton(s) {
    var pinned = isPinned(s.ticker);
    return '<button type="button" class="btn pin-btn' + (pinned ? " pinned" : "") + '" data-sd-pin="' + esc(s.ticker) + '">' + (pinned ? "★ 已加自选（点击移除）" : "+ 加入自选") + "</button>";
  }

  // [FIX-H7] 对 stat() 的 value 与 class 参数补齐 esc() 转义，防止外部数据拼入 innerHTML
  function stat(label, value, detail, c) {
    return '<div class="stat"><div class="l">' + esc(label) + '</div><div class="v ' + esc(c || "") + '">' + esc(value) + "</div>" + (detail ? '<div class="d">' + esc(detail) + "</div>" : "") + "</div>";
  }

  function quoteStatsHtml(s, q) {
    if (q === undefined) return '<p class="muted small">正在获取实时报价…</p>';
    if (q === null) return '<div class="tv-fallback">暂时无法从行情接口获取 ' + esc(s.ticker) + ' 的报价（可能是网络问题，或该证券刚上市/已停牌）。可使用下方外部链接查看。</div>';
    var cur = q.currency;
    var cn = s.market === "CN";
    var tzLabel = s.market === "HK" ? "（北京时间，免费行情约延迟 15 分钟）" : cn ? "（北京时间）" : s.market === "KR" ? "（首尔时间）" : "（美东常规盘）";
    var h = '<div class="quote-hero"><span class="qh-price">' + px(q.price, cur) + '</span><span class="qh-chg ' + cls(q.pct) + '">' + chgStr(q.change) + "（" + pctStr(q.pct) + "）</span>" +
      '<span class="muted small">更新 ' + esc(q.time || "") + tzLabel + "</span></div>";
    var ext = !cn && s.market === "US" && window.StockLiveQuotes && typeof window.StockLiveQuotes.getExtended === "function"
      ? window.StockLiveQuotes.getExtended(s.ticker)
      : null;
    if (ext && isNum(ext.price)) {
      var extBadge = ext.type === "POST_MKT" ? "lq-ext-badge lq-ext-post" : "lq-ext-badge lq-ext-pre";
      var extMeta = [];
      if (ext.time) extMeta.push(ext.time);
      if (ext.volume) extMeta.push("成交量 " + ext.volume);
      extMeta.push("来源 " + (ext.source || "CNBC"));
      h += '<div class="lq-ext lq-ext-hero"><span class="' + extBadge + '">' + esc(ext.label || "盘前") + "</span>" +
        '<span class="lq-ext-px">' + esc(px(ext.price, cur || "USD")) + "</span>" +
        (isNum(ext.pct) ? '<span class="lq-ext-pct ' + esc(cls(ext.pct)) + '">' + esc((isNum(ext.change) ? chgStr(ext.change) + "（" : "") + pctStr(ext.pct) + (isNum(ext.change) ? "）" : "")) + "</span>" : "") +
        '<span class="lq-ext-meta">' + esc(extMeta.join(" · ")) + "</span></div>";
    }
    if (cn) {
      h += '<div class="stats">' +
        stat("昨收", px(q.prevClose, cur)) +
        stat("今开", px(q.open, cur)) +
        stat("最高 / 最低", px(q.high, cur) + " / " + px(q.low, cur)) +
        stat("涨停 / 跌停", px(q.limitUp, cur) + " / " + px(q.limitDown, cur)) +
        stat("成交量", bigVol(q.volume) + " 手") +
        stat("成交额", bigTurnoverWan(q.turnoverWan)) +
        stat("换手率", isNum(q.turnoverRate) ? q.turnoverRate.toFixed(2) + "%" : "—") +
        stat("总市值", bigYi(q.mcap, cur)) +
        stat("市盈率", isNum(q.pe) ? q.pe.toFixed(2) : "—", isNum(q.pe) && q.pe < 0 ? "亏损" : "") +
        stat("市净率", isNum(q.pb) && q.pb > 0 ? q.pb.toFixed(2) : "—") +
        "</div>";
    } else {
      h += '<div class="stats">' +
        stat("昨收", px(q.prevClose, cur)) +
        stat("今开", px(q.open, cur)) +
        stat("最高 / 最低", px(q.high, cur) + " / " + px(q.low, cur)) +
        stat("52 周最高", px(q.hi52, cur)) +
        stat("52 周最低", px(q.lo52, cur)) +
        stat("成交量", bigVol(q.volume) + " 股") +
        stat("总市值", bigYi(q.mcap, cur)) +
        stat("市盈率", isNum(q.pe) ? q.pe.toFixed(2) : "—", isNum(q.pe) && q.pe < 0 ? "亏损" : "") +
        stat("市净率", isNum(q.pb) && q.pb > 0 ? q.pb.toFixed(2) : "—") +
        "</div>";
    }
    return h;
  }

  function seg(name, value, options) {
    return '<div class="seg" role="group">' + options.map(function (o) {
      return '<button type="button" data-sd-seg="' + name + '" data-val="' + o[0] + '" aria-pressed="' + (o[0] === value) + '">' + esc(o[1]) + "</button>";
    }).join("") + "</div>";
  }

  function isNoTvMarket(mk) { return mk === "HK" || mk === "CN" || mk === "KR" || mk === "OTHER"; }
  function marketZhLabel(mk) { return mk === "HK" ? "港股" : mk === "CN" ? "A 股" : mk === "KR" ? "韩股" : mk === "US" ? "美股" : "海外股票"; }

  function dynPrice(s) {
    var noTv = isNoTvMarket(s.market);
    var tv = !noTv && state.priceMode === "tv";
    var qk = gtSymbol(s.meta);
    var h = '<div id="dyn-quote" data-sym="' + esc(s.ticker) + '">' + quoteStatsHtml(s, qk ? quotes[qk] : null) + "</div>";
    if (!noTv) {
      h += '<div class="controls price-mode">' + seg("priceMode", tv ? "tv" : "kline", [["kline", "交互 K 线"], ["tv", "TradingView"]]) + "</div>";
    }
    if (tv) {
      h += '<div id="tv-chart" class="tradingview-widget-container tv-chart" aria-label="TradingView 实时行情图"></div>';
      h += '<div id="tv-fallback" class="tv-fallback" hidden>TradingView 组件加载失败（可能是网络无法访问 TradingView），可切换到「交互 K 线」。</div>';
    } else {
      h += '<div id="kx-host" class="kx-host"></div>';
      if (noTv) {
        var noteBody = s.market === "KR"
          ? "韩股行情因交易所授权限制无法在 TradingView 免费嵌入组件中显示，且腾讯公开接口未接入韩股实时 K 线，可点击下方链接在 TradingView 查看："
          : marketZhLabel(s.market) + "行情因交易所授权限制无法在 TradingView 免费嵌入组件中显示，这里使用腾讯证券公开行情绘制前复权 K 线。";
        h += '<p class="note">' + noteBody + '<a href="https://www.tradingview.com/chart/?symbol=' + encodeURIComponent(s.tvSymbol) + '" target="_blank" rel="noopener noreferrer">在 TradingView 网站查看</a></p>';
      }
    }
    h += '<p class="note">报价来源：腾讯证券公开行情' + (noTv ? "" : "；K 线由腾讯证券或 TradingView 提供") + "。行情可能有延迟，仅供参考。</p>";
    return { html: h, tv: tv, kline: !tv };
  }

  function mountTv(container, file, config, fallbackSel) {
    if (!container) return;
    container.innerHTML = "";
    var w = document.createElement("div");
    w.className = "tradingview-widget-container__widget";
    container.appendChild(w);
    var sc = document.createElement("script");
    sc.type = "text/javascript";
    sc.src = "https://s3.tradingview.com/external-embedding/" + file;
    sc.async = true;
    sc.text = JSON.stringify(config);
    container.appendChild(sc);
    setTimeout(function () {
      if (container.isConnected && !container.querySelector("iframe") && fallbackSel) {
        var fb = $(fallbackSel);
        if (fb) fb.hidden = false;
      }
    }, 15000);
  }

  function tvCommon() { return { locale: "zh_CN", colorTheme: SD.theme(), isTransparent: true }; }

  // ------------------------------------------------------------ A股 / 港股原生多期财报与估值分红（东方财富 F10 公开接口）
  var DYN_FIN_TTL_MS = 10 * 60 * 1000;
  var EM_DC_URL = "https://datacenter-web.eastmoney.com/api/data/v1/get";
  var dynFinCache = {};   // ticker -> { status: "loading"|"ready"|"error", at, periods, divInfo, market, error }
  var dynFinSeq = {};     // ticker -> request sequence
  var dynFinPromises = {}; // ticker -> in-flight Promise
  var dynFinUi = {};      // ticker -> { scope: "all"|"annual", mode: "rev"|"margin"|"cf" }

  function isCnHkMarket(mk) { return mk === "CN" || mk === "HK"; }
  function getDynFinUi(tk) {
    if (!dynFinUi[tk]) dynFinUi[tk] = { scope: "all", mode: "rev" };
    return dynFinUi[tk];
  }
  function cnSecuInfo(ticker) {
    var t = String(ticker || "").trim().toUpperCase();
    var code6 = t.replace(/\.(SS|SZ|BJ)$/i, "");
    var sfx = /\.SS$/.test(t) ? "SH" : /\.BJ$/.test(t) ? "BJ" : /\.SZ$/.test(t) ? "SZ" : (/^6/.test(code6) ? "SH" : /^[489]/.test(code6) ? "BJ" : "SZ");
    return { code6: code6, secucode: code6 + "." + sfx };
  }
  function hkSecuInfo(ticker) {
    var code = String(ticker || "").trim().toUpperCase().replace(/\.HK$/i, "").replace(/^0+/, "") || "0";
    var code5 = ("00000" + code).slice(-5);
    return { code5: code5, secucode: code5 + ".HK" };
  }
  function emUrl(params) {
    var qs = Object.keys(params).map(function (k) {
      return encodeURIComponent(k) + "=" + encodeURIComponent(params[k]);
    }).join("&");
    return EM_DC_URL + "?" + qs;
  }
  function fetchEmRows(params) {
    return fetchWithTimeout(emUrl(params), 10000, function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }).then(function (d) {
      return (d && d.result && Array.isArray(d.result.data)) ? d.result.data : [];
    });
  }
  function dfNum(v) {
    if (v === null || v === undefined || v === "") return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }
  function dfFmtCny(v, signed) {
    if (!isNum(v)) return "—";
    var a = Math.abs(v);
    var sign = v < 0 ? "−" : (signed && v > 0 ? "+" : "");
    if (a >= 1e12) return sign + "¥" + (a / 1e12).toFixed(2) + "万亿";
    if (a >= 1e8) return sign + "¥" + (a / 1e8).toFixed(a >= 1e10 ? 1 : 2) + "亿";
    if (a >= 1e4) return sign + "¥" + (a / 1e4).toFixed(1) + "万";
    return sign + "¥" + a.toFixed(0);
  }
  function dfFmtCompact(v) {
    if (!isNum(v)) return "";
    var a = Math.abs(v);
    var sign = v < 0 ? "−" : "";
    if (a >= 1e12) return sign + (a / 1e12).toFixed(1) + "万亿";
    if (a >= 1e8) return sign + (a / 1e8).toFixed(a >= 1e10 ? 0 : 1) + "亿";
    if (a >= 1e4) return sign + (a / 1e4).toFixed(0) + "万";
    return sign + a.toFixed(0);
  }
  function dfFmtPct(v, signed) {
    if (!isNum(v)) return "—";
    var sign = v < 0 ? "−" : (signed && v > 0 ? "+" : "");
    return sign + Math.abs(v).toFixed(1) + "%";
  }
  function dfShortLabel(label, dateStr) {
    var s = String(label || "").trim();
    if (s) {
      return s.replace(/^20(\d{2})年?/, "$1").replace("年度报告", "年报").replace("半年度报告", "中报");
    }
    return dateStr ? String(dateStr).slice(2, 7) : "—";
  }
  function shortHkDivText(raw) {
    var s = String(raw || "").trim();
    if (!s) return "";
    var m = /每股派(?:港币|港元|HK\$?)([\d.]+)元?/i.exec(s);
    if (m) return "每股派HK$" + m[1];
    var m2 = /每股派(?:人民币|RMB)([\d.]+)元?/i.exec(s);
    if (m2) return "每股派¥" + m2[1];
    var m3 = /每股派(?:美元|USD?)([\d.]+)元?/i.exec(s);
    if (m3) return "每股派$" + m3[1];
    return s.length > 26 ? s.slice(0, 26) + "…" : s;
  }

  function buildCnFinData(mainRows, cfRows, divRows) {
    var cfByDate = {};
    (cfRows || []).forEach(function (r) {
      var d = String(r && r.REPORT_DATE || "").slice(0, 10);
      if (d && !cfByDate[d]) cfByDate[d] = r;
    });
    var seen = {};
    var periods = [];
    (mainRows || []).forEach(function (r) {
      var d = String(r && r.REPORT_DATE || "").slice(0, 10);
      if (!d || seen[d]) return;
      seen[d] = true;
      var orgType = String(r.ORG_TYPE || "");
      var isFin = /银行|保险|证券|金融/.test(orgType);
      var lbl = String(r.REPORT_DATE_NAME || "").trim() || d;
      var rtype = String(r.REPORT_TYPE || "");
      var isAnnual = rtype === "年报" || /年报/.test(lbl) || /-12-31$/.test(d);
      var cf = cfByDate[d] || null;
      var ocf = cf ? dfNum(cf.NETCASH_OPERATE) : null;
      var capexRaw = cf ? dfNum(cf.CONSTRUCT_LONG_ASSET) : null;
      var capex = isNum(capexRaw) ? Math.abs(capexRaw) : null;
      var fcf = isNum(ocf) && isNum(capex) ? (ocf - capex) : null;
      periods.push({
        date: d,
        label: lbl,
        shortLabel: dfShortLabel(lbl, d),
        isAnnual: isAnnual,
        isFin: isFin,
        rev: dfNum(r.TOTALOPERATEREVE),
        revYoY: dfNum(r.TOTALOPERATEREVETZ),
        ni: dfNum(r.PARENTNETPROFIT),
        niYoY: dfNum(r.PARENTNETPROFITTZ),
        gm: isFin ? null : dfNum(r.XSMLL),
        nm: dfNum(r.XSJLL),
        roe: dfNum(r.ROEJQ),
        dta: dfNum(r.ZCFZL),
        eps: dfNum(r.EPSJB),
        ocf: ocf,
        capex: capex,
        fcf: fcf,
        capexPartial: false,
        cur: "CNY"
      });
    });
    periods.sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });

    var divInfo = null;
    var concrete = (divRows || []).filter(function (r) {
      var p = String(r && r.IMPL_PLAN_PROFILE || "");
      return /派|送|转/.test(p) && !/不分配|不转增/.test(p);
    });
    var pick = concrete[0] || (divRows && divRows[0]) || null;
    if (pick && pick.IMPL_PLAN_PROFILE) {
      var prof = String(pick.IMPL_PLAN_PROFILE).trim();
      var shortProf = prof.replace(/\(含税[^)]*\)/g, "").replace(/（含税[^）]*）/g, "").trim();
      divInfo = {
        profile: shortProf.length > 28 ? shortProf.slice(0, 28) + "…" : shortProf,
        fullProfile: prof,
        exDate: pick.EX_DIVIDEND_DATE ? String(pick.EX_DIVIDEND_DATE).slice(0, 10) : "",
        progress: String(pick.ASSIGN_PROGRESS || "").trim(),
        reportDate: pick.REPORT_DATE ? String(pick.REPORT_DATE).slice(0, 10) : ""
      };
    }
    return { periods: periods, divInfo: divInfo, market: "CN" };
  }

  function buildHkFinData(mainRows, cfRows, divRows) {
    // 沿用方案 A 严格口径：拆分购建固定资产（PPE）与无形资产开支，未单列固定资产时不计算 FCF
    var ppeByKey = {}, intangByKey = {}, ppeByDate = {}, intangByDate = {};
    (cfRows || []).forEach(function (r) {
      var d = String(r && r.REPORT_DATE || "").slice(0, 10);
      var dtc = String(r && r.DATE_TYPE_CODE || "").trim();
      var amt = dfNum(r && r.AMOUNT);
      if (!d || !isNum(amt)) return;
      var absAmt = Math.abs(amt);
      var item = String(r.STD_ITEM_NAME || "").trim();
      var key = d + "|" + dtc;
      if (item === "购建固定资产") {
        ppeByKey[key] = (ppeByKey[key] || 0) + absAmt;
        if (ppeByDate[d] === undefined) ppeByDate[d] = absAmt;
      } else if (item === "购建无形资产及其他资产") {
        intangByKey[key] = (intangByKey[key] || 0) + absAmt;
        if (intangByDate[d] === undefined) intangByDate[d] = absAmt;
      }
    });

    var byKey = {};
    var periods = [];
    (mainRows || []).forEach(function (r) {
      var d = String(r && r.REPORT_DATE || "").slice(0, 10);
      if (!d) return;
      var dtc = String(r.DATE_TYPE_CODE || "").trim();
      var dedupKey = d + "|" + dtc;
      if (byKey[dedupKey]) return;
      byKey[dedupKey] = true;
      var orgType = String(r.ORG_TYPE || "");
      var isFin = /银行|保险|证券|金融/.test(orgType);
      var lbl = String(r.REPORT_TYPE || "").trim() || d;
      var isAnnual = dtc === "001" || /年报/.test(lbl);
      var ocf = dfNum(r.NETCASH_OPERATE);
      var hasPpe = Object.prototype.hasOwnProperty.call(ppeByKey, dedupKey) || (!dtc && Object.prototype.hasOwnProperty.call(ppeByDate, d));
      var ppe = Object.prototype.hasOwnProperty.call(ppeByKey, dedupKey) ? ppeByKey[dedupKey] : (ppeByDate[d] || 0);
      var hasIntang = Object.prototype.hasOwnProperty.call(intangByKey, dedupKey) || (!dtc && Object.prototype.hasOwnProperty.call(intangByDate, d));
      var intang = Object.prototype.hasOwnProperty.call(intangByKey, dedupKey) ? intangByKey[dedupKey] : (intangByDate[d] || 0);
      var capex = null, fcf = null, capexPartial = false;
      if (hasPpe) {
        capex = ppe + (hasIntang ? intang : 0);
        fcf = isNum(ocf) ? (ocf - capex) : null;
      } else if (hasIntang) {
        capex = intang;
        fcf = null;
        capexPartial = true;
      }
      periods.push({
        date: d,
        label: lbl,
        shortLabel: dfShortLabel(lbl, d),
        isAnnual: isAnnual,
        isFin: isFin,
        rev: dfNum(r.OPERATE_INCOME),
        revYoY: dfNum(r.OPERATE_INCOME_YOY),
        ni: dfNum(r.HOLDER_PROFIT),
        niYoY: dfNum(r.HOLDER_PROFIT_YOY),
        gm: isFin ? null : dfNum(r.GROSS_PROFIT_RATIO),
        nm: dfNum(r.NET_PROFIT_RATIO),
        roe: dfNum(r.ROE_AVG),
        dta: dfNum(r.DEBT_ASSET_RATIO),
        eps: dfNum(r.BASIC_EPS),
        ocf: ocf,
        capex: capex,
        fcf: fcf,
        capexPartial: capexPartial,
        dpsHkd: dfNum(r.DPS_HKD),
        divRate: dfNum(r.DIVIDEND_RATE),
        cur: "CNY"
      });
    });
    periods.sort(function (a, b) {
      if (a.date !== b.date) return a.date < b.date ? 1 : -1;
      return a.isAnnual === b.isAnnual ? 0 : (a.isAnnual ? -1 : 1);
    });

    var latestWithDiv = null;
    for (var i = 0; i < periods.length; i++) {
      if (isNum(periods[i].dpsHkd) || isNum(periods[i].divRate)) { latestWithDiv = periods[i]; break; }
    }
    var divRow = null;
    for (var j = 0; j < (divRows || []).length; j++) {
      var dr = divRows[j];
      if (dr && dr.PLAN_EXPLAIN && String(dr.IS_DIVIDEND || "1") !== "0") { divRow = dr; break; }
    }
    var divInfo = null;
    if (divRow || latestWithDiv) {
      divInfo = {
        profile: divRow ? shortHkDivText(divRow.PLAN_EXPLAIN) : (latestWithDiv && isNum(latestWithDiv.dpsHkd) ? "年派 HK$" + latestWithDiv.dpsHkd.toFixed(2) : ""),
        fullProfile: divRow ? String(divRow.PLAN_EXPLAIN || "") : "",
        exDate: divRow && divRow.EX_DIVIDEND_DATE ? String(divRow.EX_DIVIDEND_DATE).slice(0, 10) : "",
        progress: divRow ? String(divRow.ASSIGN_PERIOD || divRow.ASSIGN_PROGRESS || "").trim() : "",
        dpsHkd: latestWithDiv ? latestWithDiv.dpsHkd : null,
        divRate: latestWithDiv ? latestWithDiv.divRate : null
      };
    }
    return { periods: periods, divInfo: divInfo, market: "HK" };
  }

  function fetchDynFinData(s) {
    if (s.market === "CN") {
      var ci = cnSecuInfo(s.ticker);
      return Promise.all([
        fetchEmRows({
          reportName: "RPT_F10_FINANCE_MAINFINADATA",
          columns: "SECUCODE,REPORT_DATE,REPORT_DATE_NAME,TOTALOPERATEREVE,TOTALOPERATEREVETZ,PARENTNETPROFIT,PARENTNETPROFITTZ,XSMLL,XSJLL,ROEJQ,ZCFZL,EPSJB,REPORT_TYPE,ORG_TYPE",
          filter: '(SECUCODE="' + ci.secucode + '")',
          sortColumns: "REPORT_DATE", sortTypes: "-1", pageSize: "16", pageNumber: "1"
        }),
        fetchEmRows({
          reportName: "RPT_DMSK_FN_CASHFLOW",
          columns: "SECUCODE,REPORT_DATE,NETCASH_OPERATE,CONSTRUCT_LONG_ASSET",
          filter: '(SECUCODE="' + ci.secucode + '")',
          sortColumns: "REPORT_DATE", sortTypes: "-1", pageSize: "16", pageNumber: "1"
        }).catch(function () { return []; }),
        fetchEmRows({
          reportName: "RPT_SHAREBONUS_DET",
          columns: "SECURITY_CODE,REPORT_DATE,IMPL_PLAN_PROFILE,EX_DIVIDEND_DATE,ASSIGN_PROGRESS",
          filter: '(SECURITY_CODE="' + ci.code6 + '")',
          sortColumns: "REPORT_DATE", sortTypes: "-1", pageSize: "6", pageNumber: "1"
        }).catch(function () { return []; })
      ]).then(function (all) { return buildCnFinData(all[0], all[1], all[2]); });
    }
    var hi = hkSecuInfo(s.ticker);
    return Promise.all([
      fetchEmRows({
        reportName: "RPT_HKF10_FN_MAININDICATOR",
        columns: "SECUCODE,REPORT_DATE,REPORT_TYPE,DATE_TYPE_CODE,OPERATE_INCOME,OPERATE_INCOME_YOY,HOLDER_PROFIT,HOLDER_PROFIT_YOY,GROSS_PROFIT_RATIO,NET_PROFIT_RATIO,ROE_AVG,NETCASH_OPERATE,DEBT_ASSET_RATIO,BASIC_EPS,DPS_HKD,DIVIDEND_RATE,ORG_TYPE",
        filter: '(SECUCODE="' + hi.secucode + '")',
        sortColumns: "REPORT_DATE", sortTypes: "-1", pageSize: "16", pageNumber: "1"
      }),
      fetchEmRows({
        reportName: "RPT_HKF10_FN_CASHFLOW_PC",
        columns: "SECUCODE,REPORT_DATE,STD_ITEM_NAME,AMOUNT,DATE_TYPE_CODE",
        filter: '(SECUCODE="' + hi.secucode + '")(STD_ITEM_NAME in ("购建固定资产","购建无形资产及其他资产"))',
        sortColumns: "REPORT_DATE", sortTypes: "-1", pageSize: "40", pageNumber: "1"
      }).catch(function () { return []; }),
      fetchEmRows({
        reportName: "RPT_HKF10_INFO_DIVIDEND",
        columns: "SECUCODE,EX_DIVIDEND_DATE,ASSIGN_PERIOD,PLAN_EXPLAIN,ASSIGN_PROGRESS,IS_DIVIDEND",
        filter: '(SECUCODE="' + hi.secucode + '")',
        sortColumns: "EX_DIVIDEND_DATE", sortTypes: "-1", pageSize: "6", pageNumber: "1"
      }).catch(function () { return []; })
    ]).then(function (all) { return buildHkFinData(all[0], all[1], all[2]); });
  }

  function renderDynFinChartSvg(rows, mode, isFinCo) {
    var list = rows.slice(0, 8).reverse();
    if (!list.length) return '<p class="muted small">该筛选条件下暂无可绘制的财报期数据。</p>';
    var W = 620, H = 204, PL = 18, PR = 18, PT = 22, PB = 30;
    var plotW = W - PL - PR, plotH = H - PT - PB;
    var n = list.length;
    var step = plotW / n;

    if (mode === "margin") {
      var vals = [];
      list.forEach(function (r) {
        if (!isFinCo && isNum(r.gm)) vals.push(r.gm);
        if (isNum(r.nm)) vals.push(r.nm);
      });
      if (!vals.length) return '<p class="muted small">所选报告期暂无利润率数据。</p>';
      var minV = Math.min.apply(null, vals), maxV = Math.max.apply(null, vals);
      if (minV > 0) minV = 0;
      if (maxV < 0) maxV = 0;
      var span = (maxV - minV) || 10;
      minV -= span * 0.08;
      maxV += span * 0.14;
      var yOf = function (v) { return PT + (maxV - v) / (maxV - minV) * plotH; };
      var yZero = yOf(0);
      var gmPts = [], nmPts = [];
      var dots = "", xLabels = "";
      list.forEach(function (r, idx) {
        var cx = PL + step * idx + step / 2;
        if (!isFinCo && isNum(r.gm)) {
          var gy = yOf(r.gm);
          gmPts.push(cx.toFixed(1) + "," + gy.toFixed(1));
          dots += '<circle cx="' + cx.toFixed(1) + '" cy="' + gy.toFixed(1) + '" r="3.4" fill="var(--c1)"><title>' + esc(r.label) + " 毛利率 " + dfFmtPct(r.gm) + "</title></circle>";
          dots += '<text class="df-svg-val" x="' + cx.toFixed(1) + '" y="' + (gy - 7).toFixed(1) + '" text-anchor="middle" fill="var(--c1)">' + r.gm.toFixed(1) + "%</text>";
        }
        if (isNum(r.nm)) {
          var ny = yOf(r.nm);
          nmPts.push(cx.toFixed(1) + "," + ny.toFixed(1));
          dots += '<circle cx="' + cx.toFixed(1) + '" cy="' + ny.toFixed(1) + '" r="3.4" fill="var(--c2)"><title>' + esc(r.label) + " 净利率 " + dfFmtPct(r.nm) + "</title></circle>";
          var nOff = (!isFinCo && isNum(r.gm) && Math.abs(yOf(r.gm) - ny) < 16) ? 14 : -7;
          dots += '<text class="df-svg-val" x="' + cx.toFixed(1) + '" y="' + (ny + nOff).toFixed(1) + '" text-anchor="middle" fill="var(--c2)">' + r.nm.toFixed(1) + "%</text>";
        }
        xLabels += '<text class="df-svg-x" x="' + cx.toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(r.shortLabel) + "</text>";
      });
      var legend = '<div class="df-legend">' +
        (!isFinCo ? '<span><i style="background:var(--c1)"></i>毛利率</span>' : '<span class="muted">金融类不适用毛利率</span>') +
        '<span><i style="background:var(--c2)"></i>净利率</span></div>';
      return legend + '<svg class="df-svg" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="多期利润率趋势图">' +
        '<line class="df-zero" x1="' + PL + '" y1="' + yZero.toFixed(1) + '" x2="' + (W - PR) + '" y2="' + yZero.toFixed(1) + '"/>' +
        (gmPts.length >= 2 ? '<polyline fill="none" stroke="var(--c1)" stroke-width="2" points="' + gmPts.join(" ") + '"/>' : "") +
        (nmPts.length >= 2 ? '<polyline fill="none" stroke="var(--c2)" stroke-width="2" points="' + nmPts.join(" ") + '"/>' : "") +
        dots + xLabels + "</svg>";
    }

    var k1 = mode === "cf" ? "ocf" : "rev";
    var k2 = mode === "cf" ? "fcf" : "ni";
    var n1 = mode === "cf" ? "经营现金流 OCF" : "营业收入";
    var n2 = mode === "cf" ? "自由现金流 FCF" : "归母净利润";
    var c1 = mode === "cf" ? "var(--c3)" : "var(--c1)";
    var c2 = mode === "cf" ? "var(--pos)" : "var(--c2)";
    var bVals = [0];
    var hasPartial = false;
    list.forEach(function (r) {
      if (isNum(r[k1])) bVals.push(r[k1]);
      if (isNum(r[k2])) bVals.push(r[k2]);
      if (mode === "cf" && r.capexPartial) hasPartial = true;
    });
    if (bVals.length <= 1) return '<p class="muted small">所选报告期暂无' + esc(n1) + "数据。</p>";
    var bMin = Math.min.apply(null, bVals), bMax = Math.max.apply(null, bVals);
    var bSpan = (bMax - bMin) || 1;
    bMax += bSpan * 0.14;
    if (bMin < 0) bMin -= bSpan * 0.14;
    var byOf = function (v) { return PT + (bMax - v) / (bMax - bMin) * plotH; };
    var byZero = byOf(0);
    var barW = Math.max(10, Math.min(24, step * 0.32));
    var gap = Math.max(2, Math.min(5, step * 0.06));
    var barsHtml = "", xlHtml = "";
    list.forEach(function (r, idx) {
      var cx = PL + step * idx + step / 2;
      var v1 = r[k1], v2 = r[k2];
      if (isNum(v1)) {
        var x1 = cx - gap / 2 - barW;
        var y1 = v1 >= 0 ? byOf(v1) : byZero;
        var h1 = Math.max(2, Math.abs(byOf(v1) - byZero));
        var col1 = (mode === "cf" && v1 < 0) ? "var(--neg)" : c1;
        barsHtml += '<rect x="' + x1.toFixed(1) + '" y="' + y1.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + h1.toFixed(1) + '" rx="2" fill="' + col1 + '"><title>' + esc(r.label) + " " + n1 + " " + dfFmtCny(v1, mode === "cf") + "</title></rect>";
        barsHtml += '<text class="df-svg-val" x="' + (x1 + barW / 2).toFixed(1) + '" y="' + (v1 >= 0 ? (y1 - 4) : (y1 + h1 + 10)).toFixed(1) + '" text-anchor="middle">' + esc(dfFmtCompact(v1)) + "</text>";
      }
      if (isNum(v2)) {
        var x2 = cx + gap / 2;
        var y2 = v2 >= 0 ? byOf(v2) : byZero;
        var h2 = Math.max(2, Math.abs(byOf(v2) - byZero));
        var col2 = v2 < 0 ? "var(--neg)" : c2;
        barsHtml += '<rect x="' + x2.toFixed(1) + '" y="' + y2.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + h2.toFixed(1) + '" rx="2" fill="' + col2 + '"><title>' + esc(r.label) + " " + n2 + " " + dfFmtCny(v2, true) + "</title></rect>";
        barsHtml += '<text class="df-svg-val" x="' + (x2 + barW / 2).toFixed(1) + '" y="' + (v2 >= 0 ? (y2 - 4) : (y2 + h2 + 10)).toFixed(1) + '" text-anchor="middle">' + esc(dfFmtCompact(v2)) + "</text>";
      }
      xlHtml += '<text class="df-svg-x" x="' + cx.toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(r.shortLabel) + "</text>";
    });
    var bLegend = '<div class="df-legend"><span><i style="background:' + c1 + '"></i>' + n1 + '</span><span><i style="background:' + c2 + '"></i>' + n2 + "</span>" +
      '<span class="muted">单位：CNY</span>' +
      (hasPartial ? '<span class="muted">（部分期未单列固定资产开支，不计算 FCF）</span>' : "") + "</div>";
    return bLegend + '<svg class="df-svg" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="多期' + n1 + '趋势图">' +
      '<line class="df-zero" x1="' + PL + '" y1="' + byZero.toFixed(1) + '" x2="' + (W - PR) + '" y2="' + byZero.toFixed(1) + '"/>' +
      barsHtml + xlHtml + "</svg>";
  }

  function renderDynCnHkFinInner(s, entry) {
    if (!entry || entry.status === "loading") {
      return '<p class="muted small" style="margin:6px 0">正在从东方财富 F10 拉取多期财报数据…</p>';
    }
    if (entry.status === "error") {
      return '<div class="df-err"><span>多期财报拉取失败（' + esc(entry.error || "网络异常") + '）。</span>' +
        '<button type="button" class="btn df-retry-btn" data-df-retry="' + esc(s.ticker) + '">重试加载</button></div>';
    }
    var allRows = entry.periods || [];
    if (!allRows.length) {
      return '<p class="muted small" style="margin:6px 0">东方财富 F10 暂未收录该标的的标准化财报数据，请使用下方官方公告链接查看。</p>';
    }
    var ui = getDynFinUi(s.ticker);
    var annualRows = allRows.filter(function (r) { return r.isAnnual; });
    var rows = ui.scope === "annual" ? annualRows : allRows;
    if (ui.scope === "annual" && !rows.length) rows = allRows;
    var isFinCo = allRows.some(function (r) { return r.isFin; });

    var bar = '<div class="df-bar">' +
      '<div class="seg" role="group" aria-label="财报期筛选">' +
        '<button type="button" data-df-scope="all" data-df-tk="' + esc(s.ticker) + '" aria-pressed="' + (ui.scope === "all") + '">全部报告期</button>' +
        '<button type="button" data-df-scope="annual" data-df-tk="' + esc(s.ticker) + '" aria-pressed="' + (ui.scope === "annual") + '"' + (!annualRows.length ? " disabled" : "") + '>仅年报</button>' +
      '</div>' +
      '<div class="seg" role="group" aria-label="图表指标">' +
        '<button type="button" data-df-mode="rev" data-df-tk="' + esc(s.ticker) + '" aria-pressed="' + (ui.mode === "rev") + '">营收 / 净利</button>' +
        '<button type="button" data-df-mode="margin" data-df-tk="' + esc(s.ticker) + '" aria-pressed="' + (ui.mode === "margin") + '">毛利率 / 净利率</button>' +
        '<button type="button" data-df-mode="cf" data-df-tk="' + esc(s.ticker) + '" aria-pressed="' + (ui.mode === "cf") + '">经营现金流 / FCF</button>' +
      '</div>' +
    '</div>';

    var chartHtml = '<div class="df-chart-wrap">' + renderDynFinChartSvg(rows, ui.mode, isFinCo) + "</div>";
    var tblRows = rows.slice(0, 8).map(function (r) {
      var revSub = isNum(r.revYoY) ? ' <span class="df-yoy ' + cls(r.revYoY) + '">' + dfFmtPct(r.revYoY, true) + "</span>" : "";
      var niSub = isNum(r.niYoY) ? ' <span class="df-yoy ' + cls(r.niYoY) + '">' + dfFmtPct(r.niYoY, true) + "</span>" : "";
      var fcfCell = r.capexPartial
        ? '<span class="muted small" title="仅披露无形资产及其他资产开支 ' + esc(dfFmtCny(r.capex, false)) + '，未单列购建固定资产">未单列PPE</span>'
        : '<span class="' + (isNum(r.fcf) ? (r.fcf >= 0 ? "df-pos" : "df-neg") : "") + '">' + esc(dfFmtCny(r.fcf, true)) + "</span>";
      var ocfCell = '<span class="' + (isNum(r.ocf) ? (r.ocf >= 0 ? "df-pos" : "df-neg") : "") + '">' + esc(dfFmtCny(r.ocf, true)) + "</span>";
      return "<tr>" +
        "<td>" + esc(r.label) + "</td>" +
        '<td class="num">' + esc(dfFmtCny(r.rev, false)) + revSub + "</td>" +
        '<td class="num">' + esc(dfFmtCny(r.ni, true)) + niSub + "</td>" +
        '<td class="num">' + (isFinCo ? "—" : esc(dfFmtPct(r.gm, false))) + "</td>" +
        '<td class="num">' + esc(dfFmtPct(r.nm, false)) + "</td>" +
        '<td class="num">' + esc(dfFmtPct(r.roe, false)) + "</td>" +
        '<td class="num">' + ocfCell + "</td>" +
        '<td class="num">' + fcfCell + "</td>" +
        '<td class="num">' + esc(dfFmtPct(r.dta, false)) + "</td>" +
      "</tr>";
    }).join("");

    var tblHtml = '<div class="table-wrap df-table-wrap"><table class="df-table"><thead><tr>' +
      "<th>报告期</th><th>营业收入 / 同比</th><th>归母净利 / 同比</th><th>毛利率</th><th>净利率</th><th>ROE</th><th>经营现金流</th><th>自由现金流</th><th>资产负债率</th>" +
      "</tr></thead><tbody>" + tblRows + "</tbody></table></div>";

    var noteHtml = s.market === "HK"
      ? '<p class="note">数据来源：东方财富港股 F10 公开接口（按报告期汇率统一折算为人民币 CNY；未单列购建固定资产的报告期不计算 FCF）。仅供参考，以港交所披露易原文为准。</p>'
      : '<p class="note">数据来源：东方财富 A 股 F10 公开接口（金额均为人民币 CNY，自由现金流 = 经营现金流 − 购建固定资产、无形资产和其他长期资产支付的现金）。仅供参考，以巨潮资讯原文为准。</p>';
    return bar + chartHtml + tblHtml + noteHtml;
  }

  function renderDynCnHkValInner(s, entry) {
    if (!entry || entry.status === "loading") {
      return '<p class="muted small" style="margin:6px 0">正在从东方财富 F10 补充最新财务与分红指标…</p>';
    }
    if (entry.status === "error") {
      return '<div class="df-err"><span>基本面与分红指标加载失败。</span>' +
        '<button type="button" class="btn df-retry-btn" data-df-retry="' + esc(s.ticker) + '">重试</button></div>';
    }
    var periods = entry.periods || [];
    if (!periods.length && !entry.divInfo) return "";
    var latest = periods[0] || null;
    var cfPeriod = null;
    for (var i = 0; i < periods.length; i++) {
      if (isNum(periods[i].ocf)) { cfPeriod = periods[i]; break; }
    }
    var fcfPeriod = null;
    for (var j = 0; j < periods.length; j++) {
      if (isNum(periods[j].fcf) || periods[j].capexPartial) { fcfPeriod = periods[j]; break; }
    }
    var cells = [];
    if (latest) {
      cells.push(stat("ROE（" + latest.shortLabel + "）", dfFmtPct(latest.roe, false), latest.isFin ? "金融类不适用毛利率" : ("毛利 " + dfFmtPct(latest.gm, false) + " / 净利 " + dfFmtPct(latest.nm, false))));
      cells.push(stat("资产负债率", dfFmtPct(latest.dta, false), latest.label));
    }
    if (cfPeriod) {
      cells.push(stat("经营现金流 OCF", dfFmtCny(cfPeriod.ocf, true), cfPeriod.label + "（CNY）", cfPeriod.ocf >= 0 ? "df-pos" : "df-neg"));
    }
    if (fcfPeriod) {
      if (fcfPeriod.capexPartial) {
        cells.push(stat("自由现金流 FCF", "未单列固定资产开支", fcfPeriod.label + " · 仅无形资产 " + dfFmtCny(fcfPeriod.capex, false)));
      } else {
        cells.push(stat("自由现金流 FCF", dfFmtCny(fcfPeriod.fcf, true), fcfPeriod.label + " · CapEx " + dfFmtCny(fcfPeriod.capex, false), fcfPeriod.fcf >= 0 ? "df-pos" : "df-neg"));
      }
    }
    var div = entry.divInfo;
    if (div && div.profile) {
      var divDetail = [];
      if (div.exDate) divDetail.push("除权 " + div.exDate);
      if (div.progress) divDetail.push(div.progress);
      cells.push(stat("最新分红", div.profile, divDetail.join(" · ")));
    }
    if (s.market === "HK" && div && (isNum(div.divRate) || isNum(div.dpsHkd))) {
      cells.push(stat("股息率（F10）", isNum(div.divRate) ? div.divRate.toFixed(2) + "%" : "—", isNum(div.dpsHkd) ? ("年度每股派息 HK$" + div.dpsHkd.toFixed(2)) : ""));
    } else if (latest && isNum(latest.eps)) {
      cells.push(stat("基本每股收益 EPS", (s.market === "CN" ? "¥" : "") + latest.eps.toFixed(2), latest.label));
    }
    if (!cells.length) return "";
    return '<div class="subhead"><div class="h">最新财务质量与分红（东方财富 F10）</div></div>' +
      '<div class="stats">' + cells.join("") + "</div>";
  }

  function paintDynFinHosts(s) {
    var entry = dynFinCache[s.ticker];
    var finHost = $("#dyn-cn-hk-fin");
    if (finHost && finHost.getAttribute("data-tk") === s.ticker) {
      finHost.innerHTML = renderDynCnHkFinInner(s, entry);
    }
    var valHost = $("#dyn-cn-hk-val");
    if (valHost && valHost.getAttribute("data-tk") === s.ticker) {
      valHost.innerHTML = renderDynCnHkValInner(s, entry);
    }
  }

  function loadDynFin(s, force) {
    if (!s || !isCnHkMarket(s.market)) return Promise.resolve(null);
    var tk = s.ticker;
    var cached = dynFinCache[tk];
    if (!force && cached && cached.status !== "loading" && (Date.now() - cached.at < DYN_FIN_TTL_MS)) {
      paintDynFinHosts(s);
      return Promise.resolve(cached);
    }
    if (!force && cached && cached.status === "loading" && dynFinPromises[tk]) {
      paintDynFinHosts(s);
      return dynFinPromises[tk];
    }
    var mySeq = (dynFinSeq[tk] || 0) + 1;
    dynFinSeq[tk] = mySeq;
    dynFinCache[tk] = { status: "loading", at: Date.now(), periods: [], divInfo: null, market: s.market };
    paintDynFinHosts(s);
    var p = fetchDynFinData(s).then(function (data) {
      if (dynFinSeq[tk] === mySeq) {
        dynFinCache[tk] = { status: "ready", at: Date.now(), periods: data.periods, divInfo: data.divInfo, market: data.market };
        delete dynFinPromises[tk];
        paintDynFinHosts(s);
      }
      return dynFinCache[tk];
    }).catch(function (err) {
      if (dynFinSeq[tk] === mySeq) {
        dynFinCache[tk] = { status: "error", at: Date.now(), periods: [], divInfo: null, market: s.market, error: err ? err.message : "请求失败" };
        delete dynFinPromises[tk];
        paintDynFinHosts(s);
      }
      return dynFinCache[tk];
    });
    dynFinPromises[tk] = p;
    return p;
  }

  function dynFinancials(s) {
    var qk = gtSymbol(s.meta);
    var q = qk ? quotes[qk] : null;
    var noTv = isNoTvMarket(s.market);
    var h = '<div class="subhead" style="border-top:0;padding-top:0"><div class="h">行情接口基础指标</div></div>';
    h += '<div class="stats" id="dyn-fin-stats">' + finStats(s, q) + "</div>";
    if (!noTv) {
      h += '<div class="subhead"><div class="h">财务报表与财务指标（TradingView）</div></div>';
      h += '<div id="tv-financials" class="tradingview-widget-container tv-fin" aria-label="TradingView 财务数据"></div>';
      h += '<div id="tv-fin-fallback" class="tv-fallback" hidden>TradingView 财务组件加载失败，可使用下方外部链接查看财报。</div>';
    } else if (isCnHkMarket(s.market)) {
      h += '<div class="subhead"><div class="h">多期核心财务趋势与明细（东方财富 F10）</div></div>';
      h += '<div id="dyn-cn-hk-fin" data-tk="' + esc(s.ticker) + '">' + renderDynCnHkFinInner(s, dynFinCache[s.ticker]) + "</div>";
    } else {
      h += '<p class="secondary small" style="margin:0">这是通过搜索打开的' + marketZhLabel(s.market) + '，看板没有为它人工整理逐季财报。可在以下网站查看完整财务报表与业绩公告：</p>';
    }
    h += links(s);
    return h;
  }
  function finStats(s, q) {
    if (q === undefined) return '<p class="muted small">正在获取…</p>';
    if (!q) return '<p class="muted small">暂无数据</p>';
    var cur = q.currency;
    var extra = s.market === "CN"
      ? stat("换手率", isNum(q.turnoverRate) ? q.turnoverRate.toFixed(2) + "%" : "—")
      : stat("52 周区间", px(q.lo52, cur) + " – " + px(q.hi52, cur));
    return stat("市盈率", isNum(q.pe) ? q.pe.toFixed(2) + " 倍" : "—") +
      stat("市净率", isNum(q.pb) && q.pb > 0 ? q.pb.toFixed(2) : "—") +
      stat("总市值", bigYi(q.mcap, cur)) +
      stat("流通市值", bigYi(q.floatMcap, cur)) +
      extra;
  }

  function dynAnalysis(s) {
    if (window.StockDashHooks.analysisHtml) return window.StockDashHooks.analysisHtml(s);
    var mkName = marketZhLabel(s.market);
    var noTv = isNoTvMarket(s.market);
    var h = '<div class="search-note">通过搜索打开的' + mkName + "：看板只对默认追踪的股票提供人工整理的中文财报分析，这里不做自动生成，以免出现不准确的结论。</div>";
    if (!noTv) {
      h += '<div id="tv-profile" class="tradingview-widget-container tv-profile" aria-label="TradingView 公司资料"></div>';
    }
    h += '<div class="subhead"><div class="h">查阅公司资料与公告</div></div>' + links(s);
    return h;
  }

  function dynValuation(s) {
    var qk = gtSymbol(s.meta);
    var q = qk ? quotes[qk] : null;
    var noTv = isNoTvMarket(s.market);
    var h = '<div class="stats" id="dyn-val-stats">' + finStats(s, q) + "</div>";
    h += '<p class="note">市盈率、市净率与市值来自腾讯证券公开行情，口径可能与其他平台不同。</p>';
    if (!noTv) {
      h += '<div id="tv-symbol-info" class="tradingview-widget-container tv-info" aria-label="TradingView 报价与基本面"></div>';
    } else if (isCnHkMarket(s.market)) {
      h += '<div id="dyn-cn-hk-val" data-tk="' + esc(s.ticker) + '">' + renderDynCnHkValInner(s, dynFinCache[s.ticker]) + "</div>";
    }
    h += isCnHkMarket(s.market)
      ? '<p class="note">财务质量与分红数据由浏览器直连东方财富 F10 公开接口获取；分析师一致预期目标价与催化事件请参考下方外部渠道：</p>' + links(s)
      : '<div class="search-note">预期市盈率、现金流、分析师目标价、下次财报日期与催化事件等需要人工整理或授权数据，搜索打开的股票暂不提供。可前往以下网站查看：</div>' + links(s);
    return h;
  }

  // ------------------------------------------------------------ 动态股票中文新闻（双源交叉校验 + 降级 TradingView）
  var LS_TR_CACHE = "stockdash.tr.v1";
  var DYN_NEWS_TTL_MS = 10 * 60 * 1000;
  var dynNewsCache = {};
  var dynNewsMode = {}; // ticker -> "zh" | "tv"
  var trMemCache = null;

  var DN_SOURCE_ZH = {
    "Yahoo Finance": "雅虎财经",
    "Yahoo Finance Video": "雅虎财经视频",
    "Bloomberg": "彭博社",
    "Reuters": "路透社",
    "AP": "美联社",
    "Associated Press": "美联社",
    "Investor's Business Daily": "投资者商业日报",
    "Seoul Economic Daily": "首尔经济日报",
    "NVIDIA Newsroom": "英伟达新闻中心",
    "SK hynix Newsroom": "SK 海力士新闻中心",
    "Intel IR": "英特尔投资者关系",
    "Oracle": "甲骨文官方"
  };
  var DN_EN_MONTH = {
    jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
    may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
    sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12
  };
  var DN_EN_WORD_NUM = {
    one: [1], first: [1], single: [1],
    two: [2], second: [2], both: [2], pair: [2], double: [2], twice: [2],
    three: [3], third: [3], triple: [3],
    four: [4], fourth: [4], quarter: [4],
    five: [5], fifth: [5], fifths: [5],
    six: [6], sixth: [6], seven: [7], seventh: [7],
    eight: [8], eighth: [8], nine: [9], ninth: [9],
    ten: [10], tenth: [10], dozen: [12],
    hundred: [100], hundreds: [100], thousand: [1000], thousands: [1000],
    million: [1e6], millions: [1e6], billion: [1e9], billions: [1e9],
    trillion: [1e12], trillions: [1e12], half: [0.5, 50]
  };
  var DN_EN_SCALE = { trillion: 1e12, t: 1e12, billion: 1e9, b: 1e9, million: 1e6, m: 1e6, thousand: 1e3, k: 1e3 };
  var DN_ZH_SCALE = { "万亿": 1e12, "兆": 1e12, "千亿": 1e11, "百亿": 1e10, "十亿": 1e9, "亿": 1e8, "千万": 1e7, "百万": 1e6, "万": 1e4, "千": 1e3 };
  var DN_ZH_DIGIT = { "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10 };

  function loadTrCache() {
    if (trMemCache) return trMemCache;
    try {
      var raw = sessionStorage.getItem(LS_TR_CACHE);
      trMemCache = raw ? JSON.parse(raw) : {};
      if (!trMemCache || typeof trMemCache !== "object") trMemCache = {};
    } catch (e) { trMemCache = {}; }
    return trMemCache;
  }
  function saveTrCache() {
    if (!trMemCache) return;
    try {
      var ks = Object.keys(trMemCache);
      if (ks.length > 160) {
        ks.slice(0, ks.length - 160).forEach(function (k) { delete trMemCache[k]; });
      }
      sessionStorage.setItem(LS_TR_CACHE, JSON.stringify(trMemCache));
    } catch (e) {}
  }
  function dnNeedsTranslation(s) {
    var t = String(s || "").trim();
    if (!t) return false;
    var cjk = (t.match(/[\u4e00-\u9fff]/g) || []).length;
    var lat = (t.match(/[A-Za-z]/g) || []).length + (t.match(/[\uac00-\ud7af]/g) || []).length;
    return (cjk === 0 && lat >= 4) || (cjk < 3 && lat >= 20);
  }
  function dnCleanSrc(s) {
    return String(s || "").replace(/\s+/g, " ").trim()
      .replace(/^Key Takeaways(?=[A-Z0-9])/, "Key Takeaways: ")
      .replace(/^Quick Read\s+/, "");
  }
  function dnNormalizeZh(s) {
    return String(s || "").replace(/[\u200b\u200c\u200d\ufeff]/g, "").trim()
      .replace(/英维达|恩伟达|辉达/g, "英伟达")
      .replace(/SK\s*海力士/g, "SK 海力士")
      .replace(/吉加柏林|千兆柏林|柏林千兆工厂/g, "柏林超级工厂")
      .replace(/埃隆[·\s]*马斯克/g, "埃隆·马斯克")
      .replace(/\s{2,}/g, " ");
  }
  function dnTranslateSource(src) {
    var s = String(src || "").trim();
    if (!s) return "";
    if (DN_SOURCE_ZH[s]) return DN_SOURCE_ZH[s];
    if (/\.com$/i.test(s) && DN_SOURCE_ZH[s.slice(0, -4)]) return DN_SOURCE_ZH[s.slice(0, -4)];
    return s;
  }
  function dnTruncateClean(text, maxLen) {
    var s = String(text || "").replace(/\s+/g, " ").trim();
    if (s.length <= maxLen) return s;
    var cut = s.slice(0, maxLen);
    var seps = [". ", "。", "? ", "! ", "; "];
    for (var i = 0; i < seps.length; i++) {
      var pos = cut.lastIndexOf(seps[i]);
      if (pos >= Math.floor(maxLen * 0.58)) return cut.slice(0, pos + 1).trim();
    }
    var sp = cut.lastIndexOf(" ");
    if (sp >= Math.floor(maxLen * 0.5)) cut = cut.slice(0, sp).replace(/[ ,;:\-—]+$/, "");
    return cut + "…";
  }
  function dnNumClose(a, b) {
    if (a === b) return true;
    if (a === 0 || b === 0) return Math.abs(a - b) < 1e-6;
    return Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b)) <= 0.005;
  }
  function dnExtractEnNums(src) {
    var req = [], spans = [], m;
    var reScaled = /(?:US\$|\$|USD\s*)?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(trillion|billion|million|thousand|[TBMK](?![A-Za-z0-9]))?/gi;
    while ((m = reScaled.exec(src)) !== null) {
      var prevCh = m.index > 0 ? src.charAt(m.index - 1) : "";
      if (/[A-Za-z0-9]/.test(prevCh)) continue;
      var val = parseFloat(m[1].replace(/,/g, ""));
      if (!isFinite(val)) continue;
      var unit = (m[2] || "").toLowerCase();
      if (unit === "m" && /:\d*$/.test(src.slice(Math.max(0, m.index - 4), m.index))) unit = "";
      if (unit === "k" && /10-?$/i.test(src.slice(Math.max(0, m.index - 3), m.index + m[0].length))) unit = "";
      var scale = DN_EN_SCALE[unit] || 1;
      req.push({ val: val * scale, tok: m[0].trim() });
      spans.push([m.index, m.index + m[0].length]);
    }
    var reEmb = /\d+(?:\.\d+)?/g;
    while ((m = reEmb.exec(src)) !== null) {
      var st = m.index, ed = st + m[0].length, inside = false;
      for (var i = 0; i < spans.length; i++) {
        if (spans[i][0] <= st && ed <= spans[i][1]) { inside = true; break; }
      }
      if (inside) continue;
      var v2 = parseFloat(m[0]);
      if (isFinite(v2)) req.push({ val: v2, tok: m[0] });
    }
    var opt = {};
    var words = src.toLowerCase().match(/[a-z]+/g) || [];
    for (var j = 0; j < words.length; j++) {
      var w = words[j];
      if (DN_EN_MONTH[w]) opt[DN_EN_MONTH[w]] = true;
      if (DN_EN_WORD_NUM[w]) DN_EN_WORD_NUM[w].forEach(function (v) { opt[v] = true; });
    }
    if (/four[-\s]fifths/i.test(src)) { opt[4] = true; opt[5] = true; opt[80] = true; }
    return { req: req, opt: Object.keys(opt).map(Number) };
  }
  function dnExtractZhNums(zh) {
    var found = [], spans = [], m;
    var reZh = /(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(万亿|兆|千亿|百亿|十亿|亿|千万|百万|万|千)?/g;
    while ((m = reZh.exec(zh)) !== null) {
      var prevCh = m.index > 0 ? zh.charAt(m.index - 1) : "";
      if (/[A-Za-z0-9]/.test(prevCh)) continue;
      var val = parseFloat(m[1].replace(/,/g, ""));
      if (!isFinite(val)) continue;
      var scale = DN_ZH_SCALE[m[2] || ""] || 1;
      found.push({ val: val * scale, tok: m[0].trim() });
      spans.push([m.index, m.index + m[0].length]);
    }
    var reEmb = /\d+(?:\.\d+)?/g;
    while ((m = reEmb.exec(zh)) !== null) {
      var st = m.index, ed = st + m[0].length, inside = false;
      for (var i = 0; i < spans.length; i++) {
        if (spans[i][0] <= st && ed <= spans[i][1]) { inside = true; break; }
      }
      if (inside) continue;
      var v2 = parseFloat(m[0]);
      if (isFinite(v2)) found.push({ val: v2, tok: m[0] });
    }
    var words = [];
    var reQ = /第?([一二三四])季度/g;
    while ((m = reQ.exec(zh)) !== null) words.push(DN_ZH_DIGIT[m[1]]);
    var reC = /([一二两三四五六七八九十])(?:个?月|周|年|倍|次|家|项|天|日)/g;
    while ((m = reC.exec(zh)) !== null) words.push(DN_ZH_DIGIT[m[1]]);
    return { found: found, words: words };
  }
  function verifyTranslationJs(src, zh) {
    var reasons = [];
    var s = String(src || "").trim(), z = String(zh || "").trim();
    if (!s || !z) return { ok: false, reasons: ["empty"] };
    if (z.toLowerCase() === s.toLowerCase()) reasons.push("echo_source");
    var cjk = (z.match(/[\u4e00-\u9fff]/g) || []).length;
    var nonSpace = z.replace(/\s+/g, "").length;
    var minCjk = s.length >= 20 ? 4 : 2;
    if (cjk < minCjk || (nonSpace > 0 && cjk / nonSpace < 0.22)) reasons.push("low_cjk_ratio");
    var up = z.toUpperCase();
    if (up.indexOf("MYMEMORY WARNING") >= 0 || up.indexOf("QUERY LENGTH LIMIT") >= 0 || up.indexOf("INVALID LANGUAGE PAIR") >= 0) {
      reasons.push("api_warning_text");
    }
    if (s.length >= 25) {
      var ratio = z.length / s.length;
      if (ratio < 0.14) reasons.push("too_short");
      else if (ratio > 1.65) reasons.push("too_long");
    }
    var en = dnExtractEnNums(s);
    var zn = dnExtractZhNums(z);
    var zhAll = zn.found.map(function (x) { return x.val; }).concat(zn.words);
    var enAllowed = en.req.map(function (x) { return x.val; }).concat(en.opt);
    en.req.forEach(function (it) {
      if (!zhAll.some(function (zv) { return dnNumClose(it.val, zv); })) {
        reasons.push("missing_or_scale_mismatch:" + it.tok);
      }
    });
    zn.found.forEach(function (it) {
      if (!enAllowed.some(function (ev) { return dnNumClose(it.val, ev); })) {
        reasons.push("hallucinated_num:" + it.tok);
      }
    });
    return { ok: reasons.length === 0, reasons: reasons };
  }
  window.StockDashHooks.verifyTranslationJs = verifyTranslationJs;

  function translateGoogleJs(text) {
    var url = "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=" + encodeURIComponent(text);
    return fetchWithTimeout(url, 8000, function (r) {
      if (!r.ok) return null;
      return r.json();
    }).then(function (d) {
      if (!Array.isArray(d) || !Array.isArray(d[0])) return null;
      var out = d[0].map(function (seg) { return Array.isArray(seg) && typeof seg[0] === "string" ? seg[0] : ""; }).join("");
      return out.trim() ? dnNormalizeZh(out) : null;
    }).catch(function () { return null; });
  }
  function translateMyMemoryJs(text) {
    var srcLang = /[\uac00-\ud7af]/.test(text) ? "ko" : "en";
    var url = "https://api.mymemory.translated.net/get?q=" + encodeURIComponent(text) + "&langpair=" + srcLang + "|zh-CN";
    return fetchWithTimeout(url, 8000, function (r) {
      if (!r.ok) return null;
      return r.json();
    }).then(function (d) {
      if (!d || (d.responseStatus !== 200 && d.responseStatus !== "200")) return null;
      var out = (d.responseData && d.responseData.translatedText) || "";
      return out.trim() ? dnNormalizeZh(out) : null;
    }).catch(function () { return null; });
  }
  function crossTranslateJs(rawText) {
    var cleaned = dnCleanSrc(rawText);
    if (!cleaned) return Promise.resolve({ zh: "", verified: true, crossChecked: false, engines: [] });
    if (!dnNeedsTranslation(cleaned)) return Promise.resolve({ zh: cleaned, verified: true, crossChecked: false, engines: ["native_zh"] });
    var cache = loadTrCache();
    if (cache[cleaned]) return Promise.resolve(cache[cleaned]);
    return Promise.all([translateGoogleJs(cleaned), translateMyMemoryJs(cleaned)]).then(function (pair) {
      var g = pair[0], m = pair[1];
      var gOk = g && verifyTranslationJs(cleaned, g).ok;
      var mOk = m && verifyTranslationJs(cleaned, m).ok;
      var res;
      if (gOk && mOk) res = { zh: g, verified: true, crossChecked: true, engines: ["google", "mymemory"] };
      else if (gOk) res = { zh: g, verified: true, crossChecked: false, engines: ["google"] };
      else if (mOk) res = { zh: m, verified: true, crossChecked: false, engines: ["mymemory"] };
      else res = { zh: null, verified: false, crossChecked: false, engines: [] };
      if (res.verified) { cache[cleaned] = res; saveTrCache(); }
      return res;
    });
  }

  function stripHtmlText(html) {
    if (!html) return "";
    return String(html).replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&quot;/gi, '"').replace(/&#39;/g, "'").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/\s+/g, " ").trim();
  }
  function dnFmtDate(pub) {
    if (!pub) return "";
    var ts = Date.parse(pub);
    if (!isNaN(ts)) return new Date(ts).toISOString().slice(0, 10);
    var m = String(pub).match(/\d{4}-\d{2}-\d{2}/);
    return m ? m[0] : "";
  }
  function parseRssXml(xmlText, defaultSrc) {
    try {
      var doc = new DOMParser().parseFromString(xmlText, "text/xml");
      var nodes = doc.querySelectorAll("item");
      var out = [];
      for (var i = 0; i < nodes.length; i++) {
        var it = nodes[i];
        var title = ((it.querySelector("title") && it.querySelector("title").textContent) || "").trim();
        var link = ((it.querySelector("link") && it.querySelector("link").textContent) || "").trim();
        if (!title || !/^https?:\/\//i.test(link)) continue;
        var srcEl = it.querySelector("source");
        var src = (srcEl && srcEl.textContent && srcEl.textContent.trim()) || defaultSrc || "";
        if (src && title.slice(-src.length - 3) === " - " + src) title = title.slice(0, -src.length - 3).trim();
        var desc = stripHtmlText((it.querySelector("description") && it.querySelector("description").textContent) || "");
        if (desc && desc.toLowerCase().indexOf(title.toLowerCase().slice(0, 30)) === 0 && desc.length < title.length + 40) desc = "";
        out.push({
          date: dnFmtDate((it.querySelector("pubDate") && it.querySelector("pubDate").textContent) || ""),
          title: title,
          summary: dnTruncateClean(desc, 220),
          source: src || defaultSrc || "财经资讯",
          url: link
        });
      }
      return out;
    } catch (e) { return []; }
  }
  function fetchRssViaGateways(rssUrl, defaultSrc) {
    var r2j = "https://api.rss2json.com/v1/api.json?rss_url=" + encodeURIComponent(rssUrl);
    return fetchWithTimeout(r2j, 8000, function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }).then(function (d) {
      if (!d || d.status !== "ok" || !Array.isArray(d.items)) throw new Error("rss2json empty");
      return d.items.map(function (it) {
        var title = String(it.title || "").trim();
        var link = String(it.link || "").trim();
        if (!title || !/^https?:\/\//i.test(link)) return null;
        var src = String(it.author || (d.feed && d.feed.title) || defaultSrc || "").trim();
        var mSrc = title.match(/\s+-\s+([^-]{2,40})$/);
        if (mSrc && /news\.google\.com/i.test(rssUrl)) {
          src = mSrc[1].trim();
          title = title.slice(0, mSrc.index).trim();
        }
        var desc = stripHtmlText(it.description || "");
        if (desc && desc.toLowerCase().indexOf(title.toLowerCase().slice(0, 30)) === 0 && desc.length < title.length + 40) desc = "";
        return {
          date: dnFmtDate(it.pubDate || ""),
          title: title,
          summary: dnTruncateClean(desc, 220),
          source: src || defaultSrc || "财经资讯",
          url: link
        };
      }).filter(Boolean);
    }).catch(function () {
      var ao = "https://api.allorigins.win/raw?url=" + encodeURIComponent(rssUrl);
      return fetchWithTimeout(ao, 8000, function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.text();
      }).then(function (xml) {
        return parseRssXml(xml, defaultSrc);
      });
    });
  }
  function dnRelevant(item, s) {
    var t = String((item && item.title) || "");
    if (!t) return false;
    var m = s.meta || {};
    var sym = String(s.ticker || "").split(".")[0].toLowerCase();
    var keys = [];
    if (sym.length >= 2) keys.push(sym);
    if (m.zh && m.zh.length >= 2) keys.push(m.zh);
    if (s.name && s.name.length >= 2 && keys.indexOf(s.name) < 0) keys.push(s.name);
    if (m.en) {
      var w0 = String(m.en).split(/\s+/)[0].replace(/[^A-Za-z0-9]/g, "").toLowerCase();
      if (w0.length >= 4 && keys.indexOf(w0) < 0) keys.push(w0);
    }
    var low = t.toLowerCase();
    return keys.some(function (k) {
      if (/^[a-z0-9]+$/.test(k)) return new RegExp("(^|[^a-z0-9])" + k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "([^a-z0-9]|$)", "i").test(low);
      return t.indexOf(k) >= 0;
    });
  }
  function fetchDynNewsItems(s) {
    var m = s.meta || {};
    var sym = String(s.ticker || "");
    var urls = [];
    if (s.market === "HK") {
      var hkq = (m.zh || sym) + " " + sym;
      urls.push({ url: "https://news.google.com/rss/search?q=" + encodeURIComponent(hkq) + "&hl=zh-CN&gl=HK&ceid=HK:zh-Hans", src: "Google 新闻", symScoped: false });
    } else if (s.market === "CN") {
      var cnCode = sym.replace(/\.(SS|SZ|BJ)$/i, "");
      var cnq = (m.zh || cnCode) + " " + cnCode;
      urls.push({ url: "https://news.google.com/rss/search?q=" + encodeURIComponent(cnq) + "&hl=zh-CN&gl=CN&ceid=CN:zh-Hans", src: "Google 新闻", symScoped: false });
    } else if (s.market === "KR") {
      var krCode = sym.replace(/\.K[SQ]$/i, "");
      var krq = (m.zh || m.en || krCode) + " " + krCode;
      urls.push({ url: "https://news.google.com/rss/search?q=" + encodeURIComponent(krq) + "&hl=zh-CN&gl=KR&ceid=KR:zh-Hans", src: "Google 新闻", symScoped: false });
      var krEn = (m.en || krCode) + " stock";
      urls.push({ url: "https://news.google.com/rss/search?q=" + encodeURIComponent(krEn) + "&hl=en-US&gl=US&ceid=US:en", src: "Google News", symScoped: false });
    } else {
      urls.push({ url: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=" + encodeURIComponent(sym) + "&region=US&lang=en-US", src: "Yahoo Finance", symScoped: true });
      var enWord = m.en ? String(m.en).split(/\s+/)[0].replace(/[^A-Za-z0-9]/g, "") : "";
      var gq = sym + (enWord.length >= 4 ? " " + enWord : "") + " stock";
      urls.push({ url: "https://news.google.com/rss/search?q=" + encodeURIComponent(gq) + "&hl=en-US&gl=US&ceid=US:en", src: "Google News", symScoped: false });
    }
    var idx = 0;
    function next() {
      if (idx >= urls.length) return Promise.resolve({ items: [], srcLabel: "" });
      var cur = urls[idx++];
      return fetchRssViaGateways(cur.url, cur.src).then(function (list) {
        var rel = list.filter(function (it) { return dnRelevant(it, s); });
        var picked = rel.length ? rel : (cur.symScoped ? list : []);
        if (!picked.length) return next();
        var seen = {}, clean = [];
        picked.sort(function (a, b) { return (b.date || "").localeCompare(a.date || ""); });
        picked.forEach(function (it) {
          var k = String(it.title || "").toLowerCase().replace(/[^\u4e00-\u9fffa-z0-9]+/g, "");
          if (seen[it.url] || (k.length >= 4 && seen["t:" + k])) return;
          seen[it.url] = true;
          if (k.length >= 4) seen["t:" + k] = true;
          clean.push(it);
        });
        return { items: clean.slice(0, 8), srcLabel: cur.src };
      }).catch(function () { return next(); });
    }
    return next();
  }
  function renderDynNewsInner(s, entry) {
    var mode = dynNewsMode[s.ticker] || "zh";
    var canTv = !isNoTvMarket(s.market);
    var bar = '<div class="dn-bar">' +
      '<span class="dn-status muted small">' + (
        mode === "tv" ? "TradingView 原版英文新闻" :
        !entry || entry.status === "loading" ? "正在拉取公开新闻并进行双源校验中译…" :
        entry.status === "fallback" ? esc(entry.note || (canTv ? "实时新闻网关暂不可用，已切换 TradingView 原版" : "实时新闻网关暂不可用，可使用下方外部链接查看")) :
        (entry.translating ? "新闻已加载，正在双源校验中译…" : "公开新闻实时中译 · " + esc(dnTranslateSource(entry.srcLabel) || "实时源"))
      ) + "</span>" +
      '<span class="dn-acts">' +
        (mode === "zh" ? '<button type="button" class="btn dn-btn" data-sd-news-retry="' + esc(s.ticker) + '">刷新</button>' : "") +
        (canTv ? '<button type="button" class="btn dn-btn" data-sd-news-mode="' + (mode === "tv" ? "zh" : "tv") + '" data-sd-news-tk="' + esc(s.ticker) + '">' + (mode === "tv" ? "返回中文新闻" : "TradingView 原版") + "</button>" : "") +
      "</span></div>";
    if (mode === "tv" && canTv) {
      return bar + '<div id="tv-timeline" class="tradingview-widget-container tv-news" aria-label="TradingView 新闻"></div>';
    }
    if (!entry || entry.status === "loading") {
      return bar + '<p class="muted small" style="margin:6px 0">正在拉取最新资讯并校验翻译，请稍候…</p>';
    }
    if (entry.status === "fallback" || !entry.items || !entry.items.length) {
      if (canTv) {
        return bar + '<div class="search-note" style="margin-bottom:8px">公开新闻网关暂不可用或暂未检索到相关报道，已自动展示 TradingView 原版新闻（也可点击下方「Google 新闻」看中文报道）。</div>' +
          '<div id="tv-timeline" class="tradingview-widget-container tv-news" aria-label="TradingView 新闻"></div>';
      }
      if (s.market === "CN") {
        return bar + '<div class="search-note">暂未拉取到最新 A 股新闻，可点击下方链接直接查看东方财富、雪球与巨潮资讯官方公告：</div>';
      }
      if (s.market === "KR") {
        return bar + '<div class="search-note">暂未拉取到最新韩股新闻，可点击下方链接直接查看 Google 新闻与官网公告：</div>';
      }
      return bar + '<div class="search-note">暂未拉取到最新港股新闻，可点击下方链接直接查看中文报道与披露易公告：</div>';
    }
    var listHtml = "<div>" + entry.items.map(function (n, idx) {
      var dispTitle = n.titleZh || n.title;
      var dispSum = n.summaryZh || n.summary || "";
      var dispSrc = dnTranslateSource(n.source || "");
      var hasOrig = !!((n.titleZh && n.titleZh !== n.title) || (n.summaryZh && n.summary && n.summaryZh !== n.summary));
      var badge = n.crossChecked ? '<span class="src-badge src-auto">双源校验中译</span>' :
        (n.verified && hasOrig) ? '<span class="src-badge src-auto">已校验中译</span>' :
        (!n.titleZh && dnNeedsTranslation(n.title)) ? '<span class="td-read-pill">原文 · 待译</span>' :
        '<span class="src-badge src-auto">实时资讯</span>';
      var origBtn = hasOrig ? '<button type="button" class="td-orig-btn news-orig-btn" data-news-orig="1" data-dn-idx="' + idx + '" aria-expanded="false">看原文</button>' : "";
      var origBox = hasOrig
        ? '<div class="news-orig-box" lang="en" hidden>' +
            '<div class="news-orig-t">' + esc(n.title) + "</div>" +
            (n.summary ? '<div class="news-orig-s">' + esc(n.summary) + "</div>" : "") +
          "</div>"
        : "";
      return '<div class="news-item" data-dn-item="' + idx + '"><div class="news-meta">' +
        (n.date ? "<span>" + esc(n.date) + "</span>" : "") +
        "<span>" + esc(dispSrc) + "</span>" + badge + origBtn + "</div>" +
        '<a class="news-title" href="' + esc(safeUrl(n.url)) + '" target="_blank" rel="noopener noreferrer">' + esc(dispTitle) + " ↗</a>" +
        (dispSum ? '<div class="news-sum">' + esc(dispSum) + "</div>" : "") +
        origBox + "</div>";
    }).join("") + "</div>";
    return bar + listHtml;
  }
  function paintDynNewsHost(s) {
    var host = $("#dyn-news-host");
    if (!host || host.getAttribute("data-tk") !== s.ticker) return;
    // 翻译逐条回填重绘前，记录用户已展开的「看原文」索引，重绘后原地恢复避免误折叠
    var openIdxs = {};
    var prevBtns = host.querySelectorAll ? host.querySelectorAll('.news-orig-btn[aria-expanded="true"]') : [];
    for (var i = 0; i < prevBtns.length; i++) {
      var k = prevBtns[i].getAttribute("data-dn-idx");
      if (k !== null) openIdxs[k] = true;
    }
    var entry = dynNewsCache[s.ticker];
    var canTv = !isNoTvMarket(s.market);
    host.innerHTML = renderDynNewsInner(s, entry);
    var openKeys = Object.keys(openIdxs);
    if (openKeys.length && host.querySelector) {
      openKeys.forEach(function (k) {
        var b = host.querySelector('.news-orig-btn[data-dn-idx="' + k + '"]');
        var item = b && b.closest ? b.closest(".news-item") : null;
        var box = item && item.querySelector ? item.querySelector(".news-orig-box") : null;
        if (b && box) {
          box.hidden = false;
          b.setAttribute("aria-expanded", "true");
          b.textContent = "收起原文";
        }
      });
    }
    if (canTv && (dynNewsMode[s.ticker] === "tv" || (entry && entry.status === "fallback"))) {
      mountTv($("#tv-timeline"), "embed-widget-timeline.js", Object.assign({ feedMode: "symbol", symbol: s.tvSymbol, width: "100%", height: "100%", displayMode: "regular" }, tvCommon()));
    }
  }
  var dynNewsReqSeq = {};
  function loadDynNews(s, force) {
    var tk = s.ticker;
    var canTv = !isNoTvMarket(s.market);
    if (canTv && dynNewsMode[tk] === "tv") { paintDynNewsHost(s); return; }
    var cached = dynNewsCache[tk];
    if (!force && cached && cached.status !== "loading" && (Date.now() - cached.at < DYN_NEWS_TTL_MS)) {
      paintDynNewsHost(s);
      return;
    }
    var myReqId = (dynNewsReqSeq[tk] || 0) + 1;
    dynNewsReqSeq[tk] = myReqId;
    var fbNote = canTv ? "实时新闻网关暂不可用，已切换 TradingView 原版" : "实时新闻网关暂不可用，可使用下方外部链接查看";
    dynNewsCache[tk] = { status: "loading", items: [], at: Date.now(), translating: false, srcLabel: "" };
    paintDynNewsHost(s);
    fetchDynNewsItems(s).then(function (res) {
      if (dynNewsReqSeq[tk] !== myReqId) return;
      if (!res.items || !res.items.length) {
        dynNewsCache[tk] = { status: "fallback", items: [], at: Date.now(), note: fbNote, srcLabel: "" };
        paintDynNewsHost(s);
        return;
      }
      var items = res.items.map(function (it) { return Object.assign({}, it); });
      var entry = { status: "ready", items: items, at: Date.now(), translating: items.some(function (x) { return dnNeedsTranslation(x.title); }), srcLabel: res.srcLabel };
      dynNewsCache[tk] = entry;
      paintDynNewsHost(s);
      if (!entry.translating) return;
      // 并发限流（最多 3 条同时双源翻译），逐批回填并校验
      var nextIdx = 0;
      function worker() {
        if (dynNewsReqSeq[tk] !== myReqId || nextIdx >= items.length) return Promise.resolve();
        var item = items[nextIdx++];
        var pT = crossTranslateJs(item.title);
        var pS = item.summary ? crossTranslateJs(item.summary) : Promise.resolve({ zh: "", verified: true, crossChecked: false });
        return Promise.all([pT, pS]).then(function (pair) {
          if (dynNewsReqSeq[tk] !== myReqId) return;
          var rt = pair[0], rs = pair[1];
          if (rt && rt.verified && rt.zh) {
            item.titleZh = rt.zh;
            item.verified = true;
            item.crossChecked = !!rt.crossChecked;
          }
          if (rs && rs.verified && rs.zh) item.summaryZh = rs.zh;
          paintDynNewsHost(s);
          return worker();
        });
      }
      Promise.all([worker(), worker(), worker()]).then(function () {
        if (dynNewsReqSeq[tk] !== myReqId) return;
        entry.translating = false;
        entry.at = Date.now();
        paintDynNewsHost(s);
      });
    }).catch(function () {
      if (dynNewsReqSeq[tk] !== myReqId) return;
      dynNewsCache[tk] = { status: "fallback", items: [], at: Date.now(), note: fbNote, srcLabel: "" };
      paintDynNewsHost(s);
    });
  }

  function dynNews(s) {
    var entry = dynNewsCache[s.ticker];
    var h = '<div id="dyn-news-host" data-tk="' + esc(s.ticker) + '">' + renderDynNewsInner(s, entry) + "</div>";
    h += links(s);
    return h;
  }

  window.StockDashHooks.renderDynamic = function (s) {
    var visible = SD.subModules ? SD.subModules() : state.order.filter(function (m) { return !state.hidden[m]; });
    var m = s.meta;
    var noTv = isNoTvMarket(s.market);
    var hq = "";
    if (SD.stockHeaderQuote) hq = '<div class="stock-head-quote" id="stock-head-quote">' + SD.stockHeaderQuote(s) + "</div>";
    var mkBadge = m.market === "HK"
      ? '<span class="mk mk-hk">港股 HKEX</span>'
      : m.market === "CN"
        ? '<span class="mk mk-cn">A股 ' + esc(cnExLabel(m.ex, m.symbol)) + "</span>"
        : m.market === "KR"
          ? '<span class="mk mk-kr">韩股 ' + esc(m.ex || "KRX") + "</span>"
          : '<span class="mk mk-us">美股 ' + esc(m.ex) + "</span>";
    var subEn = m.zh && m.en && m.market !== "CN" ? esc(m.en) + " · " : "";
    var h = '<div class="section-head stock-head"><h2 class="stock-title">' + esc(s.name) + '<span class="t">' + esc(s.ticker) + "</span>" +
      '<span class="n">' + subEn + "</span>" + mkBadge +
      '<span class="mk mk-search">搜索结果</span></h2>' + hq +
      '<div class="toolbar spacer">' + pinButton(s) + (window.StockPortfolio ? window.StockPortfolio.renderStockActionBtn(s) : "") + (window.StockNotes ? window.StockNotes.renderStockActionBtn(s) : "") + (window.StockCompare ? window.StockCompare.renderStockActionBtn(s) : "") + SD.seg("cols", state.cols, [["1", "单列"], ["2", "双列"]]) + "</div></div>";
    if (window.StockPortfolio && window.StockPortfolio.renderStockStrip) h += window.StockPortfolio.renderStockStrip(s);
    if (window.StockNotes && window.StockNotes.renderStockStrip) h += window.StockNotes.renderStockStrip(s);
    if (SD.stockSubtabsHtml) h += SD.stockSubtabsHtml();
    var mounts = [];
    var kxStock = null;
    h += '<div class="grid cols-' + state.cols + '">';
    visible.forEach(function (mm, pos) {
      var col = !!state.collapsed[mm];
      var body = "";
      if (!col) {
        if (mm === "price") { var r = dynPrice(s); body = r.html; if (r.tv) mounts.push("chart"); if (r.kline) mounts.push("kline"); kxStock = r.kline ? s : null; }
        else if (mm === "financials") { body = dynFinancials(s); if (!noTv) mounts.push("financials"); else if (isCnHkMarket(s.market) && mounts.indexOf("dyn-fin") < 0) mounts.push("dyn-fin"); }
        else if (mm === "analysis") { body = dynAnalysis(s); if (!noTv && !window.StockDashHooks.analysisHtml) mounts.push("profile"); }
        else if (mm === "valuation") { body = dynValuation(s); if (!noTv) mounts.push("info"); else if (isCnHkMarket(s.market) && mounts.indexOf("dyn-fin") < 0) mounts.push("dyn-fin"); }
        else if (mm === "news") { body = dynNews(s); mounts.push("dyn-news"); }
        else if (window.StockDashHooks.moduleHtml) body = window.StockDashHooks.moduleHtml(mm, s) || "";
      }
      h += SD.cardHtml ? SD.cardHtml(mm, body, col, pos, visible.length) : "";
    });
    h += "</div>";
    return { html: h, mounts: mounts, kx: kxStock };
  };

  function paintActiveDynStockDom() {
    var cur = state.tab === "stocks" && state.view ? SD.findStock(state.view) : null;
    if (!cur) return;
    if (cur.dynamic) {
      var key = gtSymbol(cur.meta);
      var rawQ = key ? quotes[key] : null;
      var q = !key ? null : ((rawQ === undefined && ovLoading["q|" + key]) ? undefined : (rawQ === undefined ? null : rawQ));
      var box = $("#dyn-quote");
      if (box) box.innerHTML = quoteStatsHtml(cur, q);
      var hq = $("#stock-head-quote");
      if (hq && SD.stockHeaderQuote) hq.innerHTML = SD.stockHeaderQuote(cur);
      var fs = $("#dyn-fin-stats"); if (fs) fs.innerHTML = finStats(cur, q);
      var vs = $("#dyn-val-stats"); if (vs) vs.innerHTML = finStats(cur, q);
    } else if (typeof SD.refreshStockQuoteDom === "function") {
      SD.refreshStockQuoteDom();
    }
  }

  // ------------------------------------------------------------ after render hook
  window.StockDashHooks.afterRender = function (s, info) {
    updateChipQuotes();
    if (!s || !s.dynamic) return;
    var seq = ++dynSeq;
    var key = gtSymbol(s.meta);
    var mounts = (info && info.mounts) || [];
    var th = SD.theme();
    if (mounts.indexOf("chart") >= 0) {
      mountTv($("#tv-chart"), "embed-widget-advanced-chart.js", { autosize: true, symbol: s.tvSymbol, interval: "D", timezone: "Asia/Shanghai", theme: th, style: "1", locale: "zh_CN", hide_side_toolbar: true, hide_legend: true, hide_volume: false, allow_symbol_change: false, calendar: false, support_host: "https://www.tradingview.com" }, "#tv-fallback");
    }
    if (mounts.indexOf("financials") >= 0) mountTv($("#tv-financials"), "embed-widget-financials.js", Object.assign({ symbol: s.tvSymbol, width: "100%", height: "100%", displayMode: "regular" }, tvCommon()), "#tv-fin-fallback");
    if (mounts.indexOf("profile") >= 0) mountTv($("#tv-profile"), "embed-widget-symbol-profile.js", Object.assign({ symbol: s.tvSymbol, width: "100%", height: "100%" }, tvCommon()));
    if (mounts.indexOf("info") >= 0) mountTv($("#tv-symbol-info"), "embed-widget-symbol-info.js", Object.assign({ symbol: s.tvSymbol, width: "100%" }, tvCommon()));
    if (mounts.indexOf("kline") >= 0 && window.StockKline) {
      var m = s.meta;
      var isKr = m.market === "KR" || /\.K[SQ]$/i.test(m.symbol || "");
      var isCn = m.market === "CN" || /\.(SS|SZ|BJ)$/i.test(m.symbol || "");
      var local = null;
      var kxHost = $("#kx-host");
      // [FIX-H3] 补齐非默认韩股与 A 股的 market/currency 映射
      window.StockKline.mount(kxHost, {
        market: m.market === "HK" ? "HK" : isCn ? "CN" : isKr ? "KR" : "US", symbol: m.symbol, ex: m.ex,
        currency: m.market === "HK" ? "HKD" : isCn ? "CNY" : isKr ? "KRW" : "USD", name: s.name, local: local,
        events: SD.extractEarningsEvents ? SD.extractEarningsEvents(s) : [],
        tvUrl: "https://www.tradingview.com/chart/?symbol=" + encodeURIComponent(s.tvSymbol)
      });
      if (SD.enrichKlineEvents) SD.enrichKlineEvents(kxHost, s);
    }
    if (mounts.indexOf("dyn-fin") >= 0) loadDynFin(s, false);
    if (mounts.indexOf("dyn-news") >= 0) loadDynNews(s, false);

    if (s.market === "US" && window.StockLiveQuotes && typeof window.StockLiveQuotes.ensureExtended === "function") {
      window.StockLiveQuotes.ensureExtended([s.ticker], false);
    }
    if (!key) {
      paintActiveDynStockDom();
      return;
    }
    // 若该标的刚刚刷新过（10 秒内）或正在 ensureOverviewData 拉取中，避免重复请求腾讯接口
    var fresh = quotes[key] !== undefined && quotesAt[key] && (Date.now() - quotesAt[key] < 10000);
    if (fresh || ovLoading["q|" + key]) {
      paintActiveDynStockDom();
      return;
    }
    fetchQuotes([key]).catch(function () { quotes[key] = null; }).then(function () {
      if (seq !== dynSeq) return;
      paintActiveDynStockDom();
      updateChipQuotes();
    });
  };

  // ------------------------------------------------------------ overview & watchlist chips for pinned
  function barsToWeekly(bars) {
    if (!bars || !bars.length) return [];
    var out = [];
    var lastWk = "";
    for (var i = 0; i < bars.length; i++) {
      var b = bars[i];
      var d = new Date(b.d + "T00:00:00Z");
      if (isNaN(d.getTime())) continue;
      // ISO week key (Monday-based)
      var day = (d.getUTCDay() + 6) % 7;
      var mon = new Date(d.getTime() - day * 86400000);
      var wk = mon.toISOString().slice(0, 10);
      if (wk === lastWk && out.length) out[out.length - 1] = { d: b.d, c: b.c };
      else { out.push({ d: b.d, c: b.c }); lastWk = wk; }
    }
    return out;
  }
  function computeM1Pct(bars) {
    if (!bars || bars.length < 15) return null;
    var last = bars[bars.length - 1];
    var targetTs = Date.parse(last.d + "T00:00:00Z") - 30 * 86400000;
    var base = null;
    for (var i = bars.length - 2; i >= 0; i--) {
      var ts = Date.parse(bars[i].d + "T00:00:00Z");
      if (ts <= targetTs) { base = bars[i]; break; }
    }
    if (!base || !isNum(base.c) || base.c <= 0) return null;
    return (last.c / base.c - 1) * 100;
  }
  function computeYtdPct(bars) {
    if (!bars || bars.length < 2) return null;
    var last = bars[bars.length - 1];
    var curYear = String(last.d || "").slice(0, 4);
    var prevYear = String(Number(curYear) - 1);
    var base = null;
    for (var i = bars.length - 1; i >= 0; i--) {
      if (String(bars[i].d || "").slice(0, 4) === prevYear) { base = bars[i]; break; }
    }
    if (!base || !isNum(base.c) || base.c <= 0) return null;
    return (last.c / base.c - 1) * 100;
  }
  function quoteDateOf(q, bars) {
    if (q && q.time) {
      var m = /(\d{4})[-/](\d{2})[-/](\d{2})/.exec(String(q.time));
      if (m) return m[1] + "-" + m[2] + "-" + m[3];
    }
    if (bars && bars.length) return bars[bars.length - 1].d;
    return "";
  }
  function mcapUsdBOf(q, cur) {
    if (!q || !isNum(q.mcap) || q.mcap <= 0) return null;
    var unitB = q.mcap / 10; // 腾讯市值单位为 1 亿 = 0.1B（原币种）
    var fxRates = (SD.state && SD.state.data && SD.state.data.fxRates) || {};
    // 优先使用 stocks.json 拉取的实时汇率（USDKRW / USDHKD / USDCNY），缺失时港币/人民币回退参考汇率，仅用于总览表跨币种市值排序
    if (cur === "KRW") {
      return isNum(fxRates.USDKRW) && fxRates.USDKRW > 0 ? unitB / fxRates.USDKRW : null;
    }
    if (cur === "HKD") {
      var hkd = isNum(fxRates.USDHKD) && fxRates.USDHKD > 0 ? fxRates.USDHKD : 7.8;
      return unitB / hkd;
    }
    if (cur === "CNY") {
      var cny = isNum(fxRates.USDCNY) && fxRates.USDCNY > 0 ? fxRates.USDCNY : 7.2;
      return unitB / cny;
    }
    return unitB;
  }

  var ovLoading = {};
  window.StockDashHooks.getDynOverviewData = function (s) {
    var key = gtSymbol(s.meta);
    var q = key ? quotes[key] : null;
    var ck = key ? key + "|day" : "";
    var bars = ck ? klines[ck] : [];
    var cur = (q && q.currency) || s.currency || (s.market === "HK" ? "HKD" : s.market === "CN" ? "CNY" : s.market === "KR" ? "KRW" : "USD");
    var kFailed = ck && klineFailAt[ck] && (Date.now() - klineFailAt[ck] < KLINE_FAIL_COOLDOWN_MS);
    var loading = !!key && (q === undefined || (bars === undefined && !kFailed));
    var m1 = bars ? computeM1Pct(bars) : null;
    var ytd = bars ? computeYtdPct(bars) : null;
    return {
      dynamic: true,
      loading: loading,
      price: q ? q.price : null,
      currency: cur,
      dayPct: q ? q.pct : null,
      m1Pct: m1,
      ytdPct: ytd,
      marketCap: q && isNum(q.mcap) ? bigYi(q.mcap, cur) : "—",
      marketCapUsdB: mcapUsdBOf(q, cur),
      revYoY: "—",
      revYoYNum: null,
      margin: null,
      marginCol: "",
      peTtm: q && isNum(q.pe) ? q.pe : null,
      lastCloseDate: quoteDateOf(q, bars),
      priceStatus: "",
      weekly: bars ? barsToWeekly(bars) : []
    };
  };

  window.StockDashHooks.ensureOverviewData = function (dynStocks) {
    if (!dynStocks || !dynStocks.length) return;
    var now = Date.now();
    var needKeys = [];
    dynStocks.forEach(function (s) {
      var key = gtSymbol(s.meta);
      if (!key) return;
      var qFresh = quotes[key] !== undefined && quotesAt[key] && (now - quotesAt[key] < QUOTE_TTL_MS);
      if (!qFresh && !ovLoading["q|" + key]) {
        ovLoading["q|" + key] = true;
        needKeys.push(key);
      }
    });
    function fetchMissingKlines() {
      var kNow = Date.now();
      var kPromises = [];
      dynStocks.forEach(function (s) {
        var key = gtSymbol(s.meta);
        if (!key) return;
        var ck = key + "|day";
        var kFresh = klines[ck] && klinesAt[ck] && (kNow - klinesAt[ck] < KLINE_TTL_MS);
        var inCooldown = klineFailAt[ck] && (kNow - klineFailAt[ck] < KLINE_FAIL_COOLDOWN_MS);
        if (!kFresh && !inCooldown && !ovLoading["k|" + ck]) {
          ovLoading["k|" + ck] = true;
          kPromises.push(
            fetchKline(s.meta, quotes[key], "day").catch(function () { klineFailAt[ck] = Date.now(); }).then(function () {
              delete ovLoading["k|" + ck];
            })
          );
        }
      });
      if (kPromises.length) {
        Promise.all(kPromises).then(function () {
          if (state.tab === "overview" && typeof SD.refreshOverviewDom === "function") SD.refreshOverviewDom(true);
          else if (state.tab === "today" && window.StockToday && typeof window.StockToday.patchLiveDom === "function") window.StockToday.patchLiveDom();
          else if (state.view === "ALL" || state.tab === "overview" || state.tab === "today") SD.render();
          else if (state.tab === "stocks") paintActiveDynStockDom();
        });
      }
    }
    if (needKeys.length) {
      fetchQuotes(needKeys).catch(function () {
        var failAt = Date.now();
        needKeys.forEach(function (k) { if (quotes[k] === undefined) { quotes[k] = null; quotesAt[k] = failAt; } });
      }).then(function () {
        needKeys.forEach(function (k) { delete ovLoading["q|" + k]; });
        paintChips();
        if (state.tab === "overview" && typeof SD.refreshOverviewDom === "function") SD.refreshOverviewDom(false);
        else if (state.tab === "today" && window.StockToday && typeof window.StockToday.patchLiveDom === "function") window.StockToday.patchLiveDom();
        else if (state.view === "ALL" || state.tab === "overview" || state.tab === "today") SD.render();
        else if (state.tab === "stocks") paintActiveDynStockDom();
        fetchMissingKlines();
      });
    } else {
      fetchMissingKlines();
    }
  };

  function allDynStocks() {
    return (state.stocks || []).filter(function (s) { return s.dynamic; });
  }

  window.StockDashHooks.renderDynChip = function (s) {
    var k = gtSymbol(s.meta);
    var q = k ? quotes[k] : null;
    var active = state.view === s.ticker && (!state.tab || state.tab === "stocks");
    var pinned = isPinned(s.ticker);
    return '<div class="chip chip-dyn' + (pinned ? "" : " chip-preview") + '" data-view="' + esc(s.ticker) + '" role="button" tabindex="0" aria-pressed="' + active + '">' +
      '<div class="chip-row"><span class="chip-name" title="' + esc(s.name) + '">' + esc(s.name) + '</span><span class="chip-ticker">' + esc(s.ticker) + "</span></div>" +
      '<div class="chip-row"><span class="chip-price">' + (q ? px(q.price, q.currency) : q === null ? "—" : "…") + '</span><span class="chip-pct ' + (q ? cls(q.pct) : "") + '">' + (q ? pctStr(q.pct) : pinned ? "" : "预览") + "</span></div>" +
      (pinned ? '<button type="button" class="chip-x" data-sd-unpin="' + esc(s.ticker) + '" aria-label="从自选移除 ' + esc(s.name) + '" title="从自选移除">×</button>' : "") +
      "</div>";
  };

  var chipFetchAt = 0;
  function updateChipQuotes() {
    var list = allDynStocks();
    if (!list.length) return;
    var keys = list.map(function (s) { return gtSymbol(s.meta); }).filter(Boolean);
    if (!keys.length) { paintChips(); return; }
    var now = Date.now();
    if (now - chipFetchAt < 20000 && keys.every(function (k) { return quotes[k] !== undefined; })) { paintChips(); return; }
    chipFetchAt = now;
    fetchQuotes(keys).then(paintChips, function () { keys.forEach(function (k) { if (quotes[k] === undefined) quotes[k] = null; }); paintChips(); });
  }
  function paintChips() {
    var byTicker = {};
    var nodes = document.querySelectorAll ? document.querySelectorAll(".chip-dyn") : [];
    for (var i = 0; i < nodes.length; i++) {
      var v = nodes[i].getAttribute("data-view");
      if (v) byTicker[v] = nodes[i];
    }
    allDynStocks().forEach(function (s) {
      var chip = byTicker[s.ticker];
      if (!chip) return;
      var k = gtSymbol(s.meta);
      var q = k ? quotes[k] : null;
      var p = chip.querySelector(".chip-price"), pc = chip.querySelector(".chip-pct");
      if (q) { p.textContent = px(q.price, q.currency); pc.textContent = pctStr(q.pct); pc.className = "chip-pct " + cls(q.pct); }
      else if (q === null) { p.textContent = "—"; }
    });
  }

  // ------------------------------------------------------------ pin actions & events
  function togglePin(sym) {
    var s = SD.findStock(sym);
    if (!s || (!s.dynamic && !s.basePreview)) return;
    if (isPinned(sym)) {
      var wasViewing = state.view === sym && (!state.tab || state.tab === "stocks");
      if (SD.watchlist) {
        if (!SD.watchlist.remove(sym)) {
          if (typeof window.alert === "function") window.alert("至少保留 1 只自选股，无法移除最后一只。");
          return;
        }
      } else {
        pins = pins.filter(function (p) { return p.symbol !== sym; });
        savePins();
      }
      adhoc = s.meta; lsSet(LS_ADHOC, adhoc);
      if (wasViewing) {
        state.view = sym;
        state.lastStock = sym;
      }
    } else {
      if (SD.watchlist) SD.watchlist.add(s.dynamic ? s.meta : s.ticker);
      else { pins.push(s.meta); savePins(); }
      if (adhoc && adhoc.symbol === sym) { adhoc = null; lsSet(LS_ADHOC, null); }
    }
    SD.render();
  }
  document.addEventListener("click", function (e) {
    var u = e.target.closest && e.target.closest("[data-sd-unpin]");
    if (u) {
      e.stopPropagation();
      var sym = u.getAttribute("data-sd-unpin");
      if (SD.watchlist) {
        if (!SD.watchlist.remove(sym)) {
          if (typeof window.alert === "function") window.alert("至少保留 1 只自选股，无法移除最后一只。");
          return;
        }
      } else {
        pins = pins.filter(function (p) { return p.symbol !== sym; });
        savePins();
        if (state.view === sym) state.view = state.stocks.length ? state.stocks[0].ticker : "ALL";
      }
      SD.saveLayout();
      SD.render();
      return;
    }
    var p = e.target.closest && e.target.closest("[data-sd-pin]");
    if (p) { togglePin(p.getAttribute("data-sd-pin")); return; }
    var nm = e.target.closest && e.target.closest("[data-sd-news-mode]");
    if (nm) {
      var mVal = nm.getAttribute("data-sd-news-mode");
      var mTk = nm.getAttribute("data-sd-news-tk");
      var ms = mTk && SD.findStock ? SD.findStock(mTk) : null;
      if (mTk && ms) {
        dynNewsMode[mTk] = mVal === "tv" ? "tv" : "zh";
        loadDynNews(ms, false);
      }
      return;
    }
    var nr = e.target.closest && e.target.closest("[data-sd-news-retry]");
    if (nr) {
      var rTk = nr.getAttribute("data-sd-news-retry");
      var rs = rTk && SD.findStock ? SD.findStock(rTk) : null;
      if (rTk && rs) {
        dynNewsMode[rTk] = "zh";
        loadDynNews(rs, true);
      }
      return;
    }
    var dfSc = e.target.closest && e.target.closest("[data-df-scope]");
    if (dfSc) {
      var scTk = dfSc.getAttribute("data-df-tk");
      var scStock = scTk && SD.findStock ? SD.findStock(scTk) : null;
      if (scTk && scStock) {
        getDynFinUi(scTk).scope = dfSc.getAttribute("data-df-scope") === "annual" ? "annual" : "all";
        paintDynFinHosts(scStock);
      }
      return;
    }
    var dfMd = e.target.closest && e.target.closest("[data-df-mode]");
    if (dfMd) {
      var mdTk = dfMd.getAttribute("data-df-tk");
      var mdStock = mdTk && SD.findStock ? SD.findStock(mdTk) : null;
      var mdVal = dfMd.getAttribute("data-df-mode");
      if (mdTk && mdStock && (mdVal === "rev" || mdVal === "margin" || mdVal === "cf")) {
        getDynFinUi(mdTk).mode = mdVal;
        paintDynFinHosts(mdStock);
      }
      return;
    }
    var dfRt = e.target.closest && e.target.closest("[data-df-retry]");
    if (dfRt) {
      var rtTk = dfRt.getAttribute("data-df-retry");
      var rtStock = rtTk && SD.findStock ? SD.findStock(rtTk) : null;
      if (rtTk && rtStock) loadDynFin(rtStock, true);
      return;
    }
    var g = e.target.closest && e.target.closest("[data-sd-seg]");
    if (g) {
      var name = g.getAttribute("data-sd-seg"), val = g.getAttribute("data-val");
      if (name === "priceMode") { state.priceMode = val; SD.savePriceMode(); SD.render(); }
    }
  }, true);
  document.addEventListener("keydown", function (e) {
    if (e.target && e.target.closest && e.target.closest("button,a")) return;
    var c = e.target.closest && e.target.closest('.chip-dyn[role="button"]');
    if (c && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); if (SD.markNav) SD.markNav(); window.scrollTo({ top: 0, behavior: "auto" }); state.view = c.getAttribute("data-view"); if (state.tab) { state.tab = "stocks"; state.lastStock = state.view; } SD.saveLayout(); SD.render(); }
  });

  // 已持有但不在自选中的搜索股票：单独拉取腾讯实时行情（美股/港股/A 股），供持仓面板计算浮盈亏
  var heldLoading = {};
  var heldAttempted = {}; // 已请求过但腾讯未返回报价 / 请求失败的 key，避免反复重渲染请求
  function heldKey(h) {
    var tk = String((h && h.ticker) || "").trim().toUpperCase();
    if (!tk) return null;
    var mk = (h && h.market) || inferMarketFromSym(tk);
    if (mk === "HK" || /\.HK$/.test(tk)) {
      var c = tk.replace(/\.HK$/, "");
      while (c.length < 5) c = "0" + c;
      return "hk" + c;
    }
    if (mk === "CN" || /\.(SS|SZ|BJ)$/.test(tk)) {
      if (/\.SS$/.test(tk)) return "sh" + tk.replace(/\.SS$/, "");
      if (/\.SZ$/.test(tk)) return "sz" + tk.replace(/\.SZ$/, "");
      if (/\.BJ$/.test(tk)) return "bj" + tk.replace(/\.BJ$/, "");
      var code6 = tk.replace(/\D/g, "");
      var pfx = /^6/.test(code6) ? "sh" : /^[489]/.test(code6) ? "bj" : "sz";
      return pfx + code6;
    }
    if (mk === "KR" || /\.K[SQ]$/.test(tk) || mk === "OTHER") {
      return null;
    }
    return "us" + tk;
  }
  window.StockDashHooks.getHeldQuote = function (ticker) {
    var tk = String(ticker || "").toUpperCase();
    var key = heldKey({ ticker: tk, market: inferMarketFromSym(tk) });
    if (!key) return { loading: false, price: null };
    var q = quotes[key];
    if (q === undefined) return (heldLoading[key] || !heldAttempted[key]) ? { loading: true } : { loading: false, price: null };
    if (!q) return { loading: false, price: null };
    return { loading: false, price: q.price, pct: q.pct, currency: q.currency, name: q.name };
  };
  window.StockDashHooks.ensureHeldQuotes = function (list) {
    if (!list || !list.length) return;
    var need = [];
    list.forEach(function (h) {
      var key = heldKey(h);
      if (key && quotes[key] === undefined && !heldLoading[key] && !heldAttempted[key]) { heldLoading[key] = true; need.push(key); }
    });
    if (!need.length) return;
    fetchQuotes(need).catch(function () {}).then(function () {
      need.forEach(function (k) { if (quotes[k] === undefined) heldAttempted[k] = true; });
      need.forEach(function (k) { delete heldLoading[k]; });
      if (state.view === "ALL" || state.tab === "overview" || state.tab === "today") SD.render();
      else if (state.tab === "stocks") paintActiveDynStockDom();
    });
  };

  // 仅当用户在「个股研究」中明确选择了另一只股票时才丢弃预览；
  // 切到「总览持仓」(view=ALL) /「事件日历」(view=MACRO) /「宏观数据」时保留预览，回到个股研究仍显示它。
  window.StockDashHooks.beforeRender = function () {
    if (!adhoc || state.view === adhoc.symbol) return;
    if (state.tab && state.tab !== "stocks") return;
    if (state.view === "ALL" || state.view === "MACRO" || !state.view) return;
    adhoc = null; lsSet(LS_ADHOC, null);
  };
  window.StockDashHooks.restoreView = function () {
    // 刷新后若上次查看的是未加自选的搜索股票，则恢复该预览
    if (adhoc && state.view === adhoc.symbol && !isPinned(adhoc.symbol)) return;
  };

  window.StockDashHooks.refreshLiveNow = function () {
    chipFetchAt = 0;
    heldAttempted = {};
    var list = allDynStocks();
    var keys = [];
    list.forEach(function (s) {
      var k = gtSymbol(s.meta);
      if (k && keys.indexOf(k) < 0) keys.push(k);
    });
    var cur = state.tab === "stocks" && state.view ? SD.findStock(state.view) : null;
    if (cur && cur.dynamic) {
      var ck = gtSymbol(cur.meta);
      if (ck && keys.indexOf(ck) < 0) keys.push(ck);
      if ($("#dyn-news-host")) loadDynNews(cur, true);
      if (($("#dyn-cn-hk-fin") || $("#dyn-cn-hk-val")) && isCnHkMarket(cur.market)) loadDynFin(cur, true);
    }
    var heldList = window.StockPortfolio && typeof window.StockPortfolio.heldNeedingQuotes === "function"
      ? window.StockPortfolio.heldNeedingQuotes()
      : [];
    heldList.forEach(function (h) {
      var hk = heldKey(h);
      if (hk && keys.indexOf(hk) < 0) keys.push(hk);
    });
    var usExtTickers = [];
    if (cur && cur.dynamic && cur.market === "US") usExtTickers.push(cur.ticker);
    list.forEach(function (s) {
      if (s.market === "US" && usExtTickers.indexOf(s.ticker) < 0) usExtTickers.push(s.ticker);
    });
    if (usExtTickers.length && window.StockLiveQuotes && typeof window.StockLiveQuotes.ensureExtended === "function") {
      window.StockLiveQuotes.ensureExtended(usExtTickers, true);
    }
    if (!keys.length) return Promise.resolve({ count: 0 });
    return fetchQuotes(keys, { force: true }).then(function (res) {
      paintChips();
      if (cur && cur.dynamic) {
        var curKey = gtSymbol(cur.meta);
        var q = curKey ? quotes[curKey] : null;
        var box = $("#dyn-quote");
        if (box) box.innerHTML = quoteStatsHtml(cur, q === undefined ? null : q);
        var hq = $("#stock-head-quote");
        if (hq && SD.stockHeaderQuote) hq.innerHTML = SD.stockHeaderQuote(cur);
        var fs = $("#dyn-fin-stats"); if (fs) fs.innerHTML = finStats(cur, q === undefined ? null : q);
        var vs = $("#dyn-val-stats"); if (vs) vs.innerHTML = finStats(cur, q === undefined ? null : q);
      }
      var okCnt = Object.keys(res || {}).filter(function (k) { return !!res[k]; }).length;
      return { count: okCnt };
    }, function () {
      paintChips();
      return { count: 0 };
    });
  };

  window.StockDashHooks.refreshDynExtendedDom = function () {
    if (state.tab !== "stocks" || !state.view) return;
    var cur = SD.findStock(state.view);
    if (!cur || !cur.dynamic) return;
    var curKey = gtSymbol(cur.meta);
    var q = curKey ? quotes[curKey] : null;
    if (q === undefined) return;
    var box = $("#dyn-quote");
    if (box) box.innerHTML = quoteStatsHtml(cur, q);
    var hq = $("#stock-head-quote");
    if (hq && SD.stockHeaderQuote) hq.innerHTML = SD.stockHeaderQuote(cur);
  };

  window.StockDashHooks.getOrLoadCnHkFin = function (s, force) { return loadDynFin(s, force); };
  window.StockDashHooks._parseQuotes = parseQuotes;
  window.StockDashHooks._fetchQuotes = fetchQuotes;
  window.StockDashHooks._fetchKline = fetchKline;
  window.StockDashHooks._buildCnFinData = buildCnFinData;
  window.StockDashHooks._buildHkFinData = buildHkFinData;
  window.StockDashHooks._renderDynCnHkFinInner = renderDynCnHkFinInner;
  window.StockDashHooks._renderDynCnHkValInner = renderDynCnHkValInner;
  loadPins();
  buildSearchDom();
  // 不再在空闲时预下载 data/universe.json（约 905 KB / 压缩约 235 KB），手机首屏不加载搜索名单
  SD.searchReady = true;
  if (SD.onSearchReady) SD.onSearchReady();
})();
