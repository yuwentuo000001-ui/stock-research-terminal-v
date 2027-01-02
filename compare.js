/* 多股横向对比（2–4 只标的：同起点归一化收益曲线 + 估值/盈利/52周分位/最大回撤横向矩阵） */
(function () {
  "use strict";

  var STORE_KEY = "stockdash.compare.v1";
  var MAX_PEERS = 4;
  var RANGES = [
    { id: "1M", label: "1月", days: 22, calDays: 31 },
    { id: "3M", label: "3月", days: 64, calDays: 92 },
    { id: "6M", label: "6月", days: 128, calDays: 184 },
    { id: "YTD", label: "今年", days: 252, ytd: true },
    { id: "1Y", label: "1年", days: 252, calDays: 366 }
  ];
  var RANGE_MAP = {};
  RANGES.forEach(function (r) { RANGE_MAP[r.id] = r; });
  var PALETTE = ["var(--c1)", "var(--c2)", "var(--c4)", "var(--c5)"];
  var QUOTE_TTL_MS = 60000;
  var FETCH_TIMEOUT_MS = 9000;

  function esc(s) {
    return String(s === null || s === undefined ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function isNum(v) { return typeof v === "number" && isFinite(v); }
  function parseNum(v) {
    if (v === null || v === undefined || v === "") return null;
    var n = Number(String(v).replace(/,/g, ""));
    return isFinite(n) ? n : null;
  }

  function normTicker(raw) {
    var s = String(raw || "").trim().toUpperCase();
    if (!s) return "";
    // 纯 6 位 A 股代码自动补后缀
    if (/^\d{6}$/.test(s)) {
      if (/^6/.test(s)) return s + ".SS";
      if (/^[489]/.test(s)) return s + ".BJ";
      return s + ".SZ";
    }
    // 纯 4-5 位港股代码自动补 .HK
    if (/^\d{4,5}$/.test(s)) {
      var d = s.replace(/^0+/, "") || "0";
      while (d.length < 4) d = "0" + d;
      return d + ".HK";
    }
    if (!/^[A-Z0-9][A-Z0-9.\-]{0,15}$/.test(s)) return "";
    var hk = /^0*(\d+)\.HK$/.exec(s);
    if (hk) {
      var hd = hk[1];
      while (hd.length < 4) hd = "0" + hd;
      return hd + ".HK";
    }
    return s;
  }

  function inferMarket(tk) {
    var t = normTicker(tk);
    if (/\.K[SQ]$/.test(t)) return "KR";
    if (/\.HK$/.test(t)) return "HK";
    if (/\.(SS|SZ|BJ)$/.test(t)) return "CN";
    return "US";
  }

  function inferCurrency(tk, cur) {
    if (cur) return String(cur).toUpperCase();
    var m = inferMarket(tk);
    return m === "HK" ? "HKD" : m === "CN" ? "CNY" : m === "KR" ? "KRW" : "USD";
  }

  function curPrefix(cur) {
    return cur === "HKD" ? "HK$" : cur === "KRW" ? "₩" : cur === "CNY" ? "¥" : "$";
  }

  function fmtPrice(v, cur) {
    if (!isNum(v)) return "—";
    if (cur === "KRW") return "₩" + Math.round(v).toLocaleString("en-US");
    var dec = Math.abs(v) < 1 ? 3 : 2;
    return curPrefix(cur) + v.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec });
  }

  function fmtPct(v, dec) {
    if (!isNum(v)) return "—";
    var d = isNum(dec) ? dec : 2;
    return (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(d) + "%";
  }

  function pctClass(v) { return !isNum(v) || v === 0 ? "" : v > 0 ? "up" : "down"; }

  function gtKeyFor(tk) {
    var t = normTicker(tk);
    var m = inferMarket(t);
    if (m === "HK") {
      var code = t.replace(/\.HK$/i, "");
      while (code.length < 5) code = "0" + code;
      return "hk" + code;
    }
    if (m === "CN") {
      if (/\.SS$/.test(t)) return "sh" + t.replace(/\.SS$/, "");
      if (/\.BJ$/.test(t)) return "bj" + t.replace(/\.BJ$/, "");
      return "sz" + t.replace(/\.SZ$/, "");
    }
    if (m === "KR") return "";
    return "us" + t.replace(/-/g, ".");
  }

  // ------------------------------------------------------------ storage
  var cmpState = { tickers: [], range: "6M" };

  function loadState() {
    cmpState = { tickers: [], range: "6M" };
    try {
      var raw = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
      if (raw && typeof raw === "object") {
        if (Array.isArray(raw.tickers)) {
          var seen = {};
          raw.tickers.forEach(function (t) {
            var nt = normTicker(t);
            if (nt && !seen[nt] && cmpState.tickers.length < MAX_PEERS) {
              seen[nt] = true;
              cmpState.tickers.push(nt);
            }
          });
        }
        if (typeof raw.range === "string" && RANGE_MAP[raw.range]) cmpState.range = raw.range;
      }
    } catch (e) {}
  }
  function saveState() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(cmpState)); return true; } catch (e) { return false; }
  }
  loadState();

  function defaultSeedTickers() {
    var SD = window.StockDash;
    var out = [];
    if (SD && SD.state && Array.isArray(SD.state.stocks)) {
      SD.state.stocks.filter(function (s) { return !s.preview; }).slice(0, 3).forEach(function (s) {
        var nt = normTicker(s.ticker);
        if (nt && out.indexOf(nt) < 0) out.push(nt);
      });
    }
    return out;
  }

  function ensureSeeded() {
    if (cmpState.tickers.length >= 2) return;
    var seeds = defaultSeedTickers();
    seeds.forEach(function (tk) {
      if (cmpState.tickers.length < 3 && cmpState.tickers.indexOf(tk) < 0) cmpState.tickers.push(tk);
    });
    if (cmpState.tickers.length) saveState();
  }

  function getList() { return cmpState.tickers.slice(); }
  function has(tk) { return cmpState.tickers.indexOf(normTicker(tk)) >= 0; }
  function add(tk) {
    var nt = normTicker(tk);
    if (!nt) return { ok: false, error: "请输入有效的股票代码（如 NVDA、0700.HK、600519）。" };
    if (cmpState.tickers.indexOf(nt) >= 0) return { ok: true, already: true };
    if (cmpState.tickers.length >= MAX_PEERS) return { ok: false, error: "最多同时对比 " + MAX_PEERS + " 只标的，请先移除 1 只。" };
    cmpState.tickers.push(nt);
    saveState();
    return { ok: true };
  }
  function remove(tk) {
    var nt = normTicker(tk);
    var idx = cmpState.tickers.indexOf(nt);
    if (idx < 0) return false;
    cmpState.tickers.splice(idx, 1);
    saveState();
    return true;
  }
  function toggle(tk) {
    if (has(tk)) { remove(tk); return { added: false }; }
    var res = add(tk);
    return { added: !!res.ok, error: res.error || "" };
  }

  // ------------------------------------------------------------ pure data parsers & curve math
  function parseTencentCompare(text) {
    var out = {};
    String(text || "").split(";").forEach(function (line) {
      var m = /v_([^=]+)="([^"]*)"/.exec(line);
      if (!m) return;
      var key = m[1].trim();
      var f = m[2].split("~");
      if (f.length < 35 || !f[3]) return;
      var price = parseNum(f[3]);
      if (!isNum(price) || price <= 0) return;
      var hk = key.indexOf("hk") === 0;
      var cn = /^(sh|sz|bj)/.test(key);
      var q = {
        key: key,
        name: String(f[1] || "").trim(),
        price: price,
        pct: parseNum(f[32]),
        pe: parseNum(f[39]),
        mcap: parseNum(f[45]),
        hi52: cn ? null : parseNum(f[48]),
        lo52: cn ? null : parseNum(f[49]),
        currency: cn ? "CNY" : (hk ? (String(f[75] || "").trim() || "HKD") : (String(f[35] || "").trim() || "USD")),
        pb: cn ? parseNum(f[46]) : (hk ? parseNum(f[58]) : parseNum(f[51])),
        divYield: hk ? parseNum(f[47]) : null
      };
      if (q.mcap !== null && q.mcap <= 0) q.mcap = null;
      if (q.pe !== null && q.pe === 0) q.pe = null;
      if (q.pb !== null && q.pb <= 0) q.pb = null;
      if (q.divYield !== null && q.divYield < 0) q.divYield = null;
      out[key] = q;
    });
    return out;
  }

  function shiftCalendarDate(isoDate, deltaDays) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || ""));
    if (!m) return "";
    var dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
    var y = dt.getUTCFullYear();
    var mo = String(dt.getUTCMonth() + 1).padStart(2, "0");
    var da = String(dt.getUTCDate()).padStart(2, "0");
    return y + "-" + mo + "-" + da;
  }

  /**
   * 归一化多只标的日 K 线：
   * - 以组内最新交易日为锚按统一自然日窗口（支持 YTD / 1M / 3M / 6M / 1Y）对齐跨市场区间起点；
   * - 每只标的以窗口首日收盘价归零（0.0%）；
   * - 生成休市日沿用映射（carryByDate），便于跨市场悬停查看；
   * - 计算区间累计收益（totalReturnPct）、最大回撤（maxDrawdownPct <= 0）、年化波动率（annVolPct）与收益回撤比（calmarRatio）。
   */
  function buildNormalizedSeries(seriesInputs, rangeKey) {
    var rObj = RANGE_MAP[rangeKey] || RANGE_MAP["6M"];
    var winDays = rObj.days || 128;
    var cleaned = (seriesInputs || []).map(function (item) {
      var raw = Array.isArray(item.bars) ? item.bars.filter(function (b) { return b && b.d && isNum(b.c) && b.c > 0; }) : [];
      return { item: item, raw: raw };
    });

    var maxDate = "";
    cleaned.forEach(function (entry) {
      if (entry.raw.length) {
        var lastD = String(entry.raw[entry.raw.length - 1].d);
        if (!maxDate || lastD > maxDate) maxDate = lastD;
      }
    });
    var cutoffDate = "";
    if (/^\d{4}-\d{2}-\d{2}$/.test(maxDate)) {
      cutoffDate = rObj.ytd ? (maxDate.slice(0, 4) + "-01-01") : shiftCalendarDate(maxDate, -(rObj.calDays || 184));
    }

    var dateSet = {};
    var processed = cleaned.map(function (entry) {
      var item = entry.item;
      var raw = entry.raw;
      var sliced = cutoffDate
        ? raw.filter(function (b) { return String(b.d) >= cutoffDate; })
        : raw.slice(Math.max(0, raw.length - winDays));
      if (!rObj.ytd && sliced.length < 2 && raw.length >= 2) {
        sliced = raw.slice(Math.max(0, raw.length - winDays));
      }
      var yearSlice = raw.slice(Math.max(0, raw.length - 252));
      var hi52 = null, lo52 = null;
      yearSlice.forEach(function (b) {
        var h = isNum(b.h) && b.h > 0 ? b.h : b.c;
        var l = isNum(b.l) && b.l > 0 ? b.l : b.c;
        hi52 = hi52 === null ? h : Math.max(hi52, h);
        lo52 = lo52 === null ? l : Math.min(lo52, l);
      });
      if (sliced.length < 2) {
        return {
          ticker: item.ticker,
          name: item.name || item.ticker,
          currency: inferCurrency(item.ticker, item.currency),
          pts: [],
          byDate: {},
          carryByDate: {},
          totalReturnPct: null,
          maxDrawdownPct: null,
          annVolPct: null,
          calmarRatio: null,
          hi52: hi52,
          lo52: lo52
        };
      }
      var base = sliced[0].c;
      var peak = base;
      var maxDd = 0;
      var pts = [];
      var byDate = {};
      var dailyRets = [];
      var prevC = null;
      sliced.forEach(function (b) {
        if (b.c > peak) peak = b.c;
        var dd = peak > 0 ? ((b.c / peak - 1) * 100) : 0;
        if (dd < maxDd) maxDd = dd;
        if (isNum(prevC) && prevC > 0) dailyRets.push(b.c / prevC - 1);
        prevC = b.c;
        var pct = (b.c / base - 1) * 100;
        var pt = { d: b.d, v: pct, c: b.c };
        pts.push(pt);
        byDate[b.d] = pt;
        dateSet[b.d] = true;
      });
      var annVolPct = null;
      if (dailyRets.length >= 5) {
        var sumR = 0;
        dailyRets.forEach(function (r) { sumR += r; });
        var meanR = sumR / dailyRets.length;
        var sumSq = 0;
        dailyRets.forEach(function (r) { var diff = r - meanR; sumSq += diff * diff; });
        var std = Math.sqrt(sumSq / (dailyRets.length - 1));
        annVolPct = std * Math.sqrt(252) * 100;
      }
      var totalRet = pts[pts.length - 1].v;
      var calmarRatio = maxDd < -0.1 ? (totalRet / Math.abs(maxDd)) : null;
      return {
        ticker: item.ticker,
        name: item.name || item.ticker,
        currency: inferCurrency(item.ticker, item.currency),
        pts: pts,
        byDate: byDate,
        carryByDate: {},
        totalReturnPct: totalRet,
        maxDrawdownPct: maxDd,
        annVolPct: annVolPct,
        calmarRatio: calmarRatio,
        hi52: hi52,
        lo52: lo52
      };
    });
    var dates = Object.keys(dateSet).sort();
    processed.forEach(function (sr) {
      var lastPt = null;
      dates.forEach(function (d) {
        if (sr.byDate[d]) {
          lastPt = sr.byDate[d];
          sr.carryByDate[d] = { d: d, v: lastPt.v, c: lastPt.c, carried: false };
        } else if (lastPt) {
          sr.carryByDate[d] = { d: d, v: lastPt.v, c: lastPt.c, carried: true };
        }
      });
    });
    return { dates: dates, cutoffDate: cutoffDate, series: processed };
  }

  /**
   * 计算两两标的日收益率 Pearson 相关性矩阵（[-1, 1]）。
   * 仅在共同交易日有效日收益率样本数 >= 5 时输出相关系数，否则为 null。
   */
  function computeCorrelationMatrix(seriesList) {
    var list = Array.isArray(seriesList) ? seriesList : [];
    var retMaps = list.map(function (sr) {
      var m = {};
      var pts = (sr && Array.isArray(sr.pts)) ? sr.pts : [];
      for (var i = 1; i < pts.length; i++) {
        var prev = pts[i - 1], cur = pts[i];
        if (prev && cur && isNum(prev.c) && prev.c > 0 && isNum(cur.c) && cur.d) {
          m[cur.d] = cur.c / prev.c - 1;
        }
      }
      return m;
    });
    var matrix = list.map(function (_, i) {
      return list.map(function (__, j) {
        if (i === j) return { r: 1, n: Object.keys(retMaps[i]).length };
        var ma = retMaps[i], mb = retMaps[j];
        var xs = [], ys = [];
        Object.keys(ma).forEach(function (d) {
          if (Object.prototype.hasOwnProperty.call(mb, d)) {
            xs.push(ma[d]);
            ys.push(mb[d]);
          }
        });
        var n = xs.length;
        if (n < 5) return { r: null, n: n };
        var sx = 0, sy = 0;
        for (var k = 0; k < n; k++) { sx += xs[k]; sy += ys[k]; }
        var mx = sx / n, my = sy / n;
        var cov = 0, vx = 0, vy = 0;
        for (var t = 0; t < n; t++) {
          var dx = xs[t] - mx, dy = ys[t] - my;
          cov += dx * dy;
          vx += dx * dx;
          vy += dy * dy;
        }
        if (vx <= 1e-18 || vy <= 1e-18) return { r: null, n: n };
        var r = cov / Math.sqrt(vx * vy);
        r = Math.max(-1, Math.min(1, r));
        return { r: r, n: n };
      });
    });
    return {
      tickers: list.map(function (s) { return s.ticker; }),
      names: list.map(function (s) { return s.name || s.ticker; }),
      matrix: matrix
    };
  }

  // ------------------------------------------------------------ live data loading
  var quoteCache = {};   // gtKey -> { at, data }
  var barsCache = {};    // ticker -> { bars, loading, error }
  var loadSeq = 0;

  function fetchWithTimeout(url, parseFn) {
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = null;
    var timeout = new Promise(function (_, rej) {
      timer = setTimeout(function () { if (ctrl) ctrl.abort(); rej(new Error("请求超时")); }, FETCH_TIMEOUT_MS);
    });
    var opts = ctrl ? { signal: ctrl.signal, cache: "no-store" } : { cache: "no-store" };
    var req = fetch(url, opts).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return parseFn(r);
    });
    return Promise.race([req, timeout]).then(
      function (v) { clearTimeout(timer); return v; },
      function (e) { clearTimeout(timer); throw e; }
    );
  }

  function findKnownStock(tk) {
    var SD = window.StockDash;
    var nt = normTicker(tk);
    if (!SD || !nt) return null;
    var s = SD.findStock ? SD.findStock(nt) : null;
    if (!s && SD.baseStockMap) s = SD.baseStockMap()[nt] || null;
    return s;
  }

  function klineSrcFor(tk) {
    var nt = normTicker(tk);
    var s = findKnownStock(nt);
    var m = inferMarket(nt);
    var cur = inferCurrency(nt, s && s.currency);
    var ex = m === "CN"
      ? (/\.SS$/.test(nt) ? "SSE" : /\.BJ$/.test(nt) ? "BSE" : "SZSE")
      : (s && s.exchange && /NYSE Arca|AMEX/i.test(s.exchange) ? "AMEX" : s && s.exchange && /^NYSE/.test(s.exchange) ? "NYSE" : "NASDAQ");
    return {
      market: m,
      symbol: nt,
      ex: ex,
      currency: cur,
      name: (s && s.name) || nt,
      local: s && !s.dynamic ? { daily: s.ohlcv || [], weekly: s.weekly || [] } : null
    };
  }

  function ensureCompareData() {
    var tks = cmpState.tickers.slice();
    if (!tks.length) return;
    var seq = ++loadSeq;
    var now = Date.now();

    // 1. 批量拉取腾讯公开行情（补齐 PB / PE / 52W / 市值）
    var needKeys = [];
    tks.forEach(function (tk) {
      var gk = gtKeyFor(tk);
      if (!gk) return;
      var hit = quoteCache[gk];
      if (!hit || now - hit.at > QUOTE_TTL_MS) needKeys.push(gk);
    });
    var pQuotes = needKeys.length
      ? fetchWithTimeout("https://qt.gtimg.cn/q=" + needKeys.join(","), function (r) { return r.arrayBuffer(); })
          .then(function (buf) {
            var txt = typeof TextDecoder !== "undefined" ? new TextDecoder("gbk").decode(buf) : "";
            var parsed = parseTencentCompare(txt);
            var at = Date.now();
            needKeys.forEach(function (k) { quoteCache[k] = { at: at, data: parsed[k] || null }; });
          }).catch(function () {})
      : Promise.resolve();

    // 2. 并发复用 StockKline.load 拉取真实前复权日 K 线
    var pBars = Promise.all(tks.map(function (tk) {
      if (barsCache[tk] && Array.isArray(barsCache[tk].bars) && barsCache[tk].bars.length >= 2) {
        return Promise.resolve();
      }
      barsCache[tk] = { bars: [], loading: true, error: "" };
      if (!window.StockKline || typeof window.StockKline.load !== "function") {
        barsCache[tk] = { bars: [], loading: false, error: "K 线模块未就绪" };
        return Promise.resolve();
      }
      return window.StockKline.load(klineSrcFor(tk), "day").then(function (r) {
        barsCache[tk] = { bars: (r && r.bars) || [], loading: false, error: "" };
      }).catch(function (e) {
        barsCache[tk] = { bars: [], loading: false, error: (e && e.message) || "加载失败" };
      });
    }));

    Promise.all([pQuotes, pBars]).then(function () {
      if (seq !== loadSeq) return;
      if (modalEl && !modalEl.hidden) renderModal();
    });
  }

  function mcapToUsdB(mcapYi, cur) {
    if (!isNum(mcapYi) || mcapYi <= 0) return null;
    var c = String(cur || "USD").toUpperCase();
    if (c === "USD") return mcapYi / 10;
    var SD = window.StockDash;
    var fx = SD && SD.state && SD.state.data && SD.state.data.fxRates;
    if (!fx) return null;
    if (c === "HKD" && isNum(fx.USDHKD) && fx.USDHKD > 0) return (mcapYi / fx.USDHKD) / 10;
    if (c === "CNY" && isNum(fx.USDCNY) && fx.USDCNY > 0) return (mcapYi / fx.USDCNY) / 10;
    if (c === "KRW" && isNum(fx.USDKRW) && fx.USDKRW > 0) return (mcapYi / fx.USDKRW) / 10;
    return null;
  }

  function parseYoyNum(raw) {
    if (isNum(raw)) return raw;
    var m = /([+\-−]?\d+(?:\.\d+)?)\s*%/.exec(String(raw || ""));
    if (!m) return null;
    return Number(m[1].replace("−", "-"));
  }

  function readSsJson(key) {
    try {
      var ss = window.sessionStorage;
      if (!ss || typeof ss.getItem !== "function") return null;
      var raw = ss.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function lookupScreenerDivYield(nt, price) {
    var m = inferMarket(nt);
    if (m === "US") {
      var scUs = readSsJson("stockdash.screener.us.ext.v1");
      var uHit = scUs && scUs[nt];
      if (uHit && uHit.status === "ok" && isNum(uHit.divRate) && uHit.divRate > 0 && uHit.divRate < 50) return uHit.divRate;
    } else if (m === "HK") {
      var scHk = readSsJson("stockdash.screener.hk.ext.v1");
      var hHit = scHk && scHk[nt];
      if (hHit && hHit.status === "ok" && isNum(hHit.divRate) && hHit.divRate > 0 && hHit.divRate < 50) return hHit.divRate;
    } else if (m === "CN" && isNum(price) && price > 0) {
      var scCn = readSsJson("stockdash.screener.cn.ext.v1");
      var cHit = scCn && (scCn[nt] || scCn[nt.replace(/\.SH$/, ".SS")] || scCn[nt.replace(/\.SS$/, ".SH")]);
      if (cHit && cHit.status === "ok" && isNum(cHit.ttmDivPerShare) && cHit.ttmDivPerShare > 0 && !cHit.ttmHasBonusShare) {
        var calcYield = (cHit.ttmDivPerShare / price) * 100;
        if (isNum(calcYield) && calcYield > 0 && calcYield < 50) return Math.round(calcYield * 100) / 100;
      }
    }
    return null;
  }

  function buildPeerProfile(tk, normEntry) {
    var nt = normTicker(tk);
    var s = findKnownStock(nt);
    var gk = gtKeyFor(nt);
    var tq = gk && quoteCache[gk] ? quoteCache[gk].data : null;
    var lq = window.StockLiveQuotes && typeof window.StockLiveQuotes.get === "function" ? window.StockLiveQuotes.get(nt) : null;
    var cur = inferCurrency(nt, (s && s.currency) || (tq && tq.currency));
    var name = (s && s.name) || (tq && tq.name) || nt;

    // 价格与日涨跌（优先实时价）
    var price = null, dayPct = null;
    if (lq && isNum(lq.price) && lq.price > 0 && (!lq.currency || lq.currency === cur)) {
      price = lq.price;
      dayPct = isNum(lq.pct) ? lq.pct : null;
    } else if (tq && isNum(tq.price)) {
      price = tq.price;
      dayPct = isNum(tq.pct) ? tq.pct : null;
    } else if (s && isNum(s.price)) {
      price = s.price;
      dayPct = isNum(s.dayPct) ? s.dayPct : null;
    }

    var val = (s && s.valuation) || {};
    var lastQ = (s && Array.isArray(s.quarters) && s.quarters.length) ? s.quarters[s.quarters.length - 1] : null;
    var mcapUsdB = (s && isNum(s.marketCapUsdB)) ? s.marketCapUsdB : (tq && isNum(tq.mcap) ? mcapToUsdB(tq.mcap, cur) : null);
    var mcapLabel = (s && s.marketCap) ? s.marketCap : (tq && isNum(tq.mcap) ? (tq.mcap >= 10000 ? (tq.mcap / 10000).toFixed(2) + " 万亿" : tq.mcap.toFixed(0) + " 亿") + " " + cur : "—");
    var peTtm = isNum(val.peTtm) ? val.peTtm : (tq && isNum(tq.pe) ? tq.pe : null);
    var peFwd = isNum(val.peFwd) ? val.peFwd : null;
    var pb = (tq && isNum(tq.pb)) ? tq.pb : (isNum(val.pb) ? val.pb : null);
    var divYield = (tq && isNum(tq.divYield))
      ? tq.divYield
      : (s && isNum(s.dividendYield) && s.dividendYield > 0 ? s.dividendYield
        : (isNum(val.divYield) && val.divYield > 0 ? val.divYield : lookupScreenerDivYield(nt, price)));
    var revYoYText = lastQ && lastQ.yoy ? String(lastQ.yoy) : "—";
    var revYoYNum = lastQ ? parseYoyNum(lastQ.yoy) : null;
    var margin = lastQ && isNum(lastQ.margin) ? lastQ.margin : null;
    var marginCol = (s && s.marginCol) || "利润率";

    var hi52 = (s && isNum(s.hi52)) ? s.hi52 : (tq && isNum(tq.hi52) && tq.hi52 > 0 ? tq.hi52 : (normEntry ? normEntry.hi52 : null));
    var lo52 = (s && isNum(s.lo52)) ? s.lo52 : (tq && isNum(tq.lo52) && tq.lo52 > 0 ? tq.lo52 : (normEntry ? normEntry.lo52 : null));
    var pos52 = (isNum(price) && isNum(hi52) && isNum(lo52) && hi52 > lo52)
      ? Math.max(0, Math.min(100, ((price - lo52) / (hi52 - lo52)) * 100))
      : null;

    return {
      ticker: nt,
      name: name,
      currency: cur,
      price: price,
      dayPct: dayPct,
      mcapUsdB: mcapUsdB,
      mcapLabel: mcapLabel,
      peTtm: peTtm,
      peFwd: peFwd,
      pb: pb,
      divYield: divYield,
      revYoYText: revYoYText,
      revYoYNum: revYoYNum,
      margin: margin,
      marginCol: marginCol,
      hi52: hi52,
      lo52: lo52,
      pos52: pos52,
      totalReturnPct: normEntry ? normEntry.totalReturnPct : null,
      maxDrawdownPct: normEntry ? normEntry.maxDrawdownPct : null,
      annVolPct: normEntry ? normEntry.annVolPct : null,
      calmarRatio: normEntry ? normEntry.calmarRatio : null
    };
  }

  // ------------------------------------------------------------ SVG normalized chart
  function renderChartSvg(normData) {
    var dates = normData.dates;
    var series = normData.series;
    var hasAnyPts = series.some(function (sr) { return sr.pts.length >= 2; });
    if (!dates.length || !hasAnyPts) {
      return '<div class="cmp-chart-empty muted small">正在加载或暂无可对比的历史日 K 线数据…</div>';
    }
    var W = 680, H = 230, Lp = 48, Rp = W - 14, Tp = 14, Bp = H - 28;
    var pw = Rp - Lp, ph = Bp - Tp;
    var lo = 0, hi = 0;
    series.forEach(function (sr) {
      sr.pts.forEach(function (p) {
        if (p.v < lo) lo = p.v;
        if (p.v > hi) hi = p.v;
      });
    });
    if (hi - lo < 4) { hi += 2; lo -= 2; }
    var pad = (hi - lo) * 0.12;
    var yLo = lo - pad, yHi = hi + pad;
    var dateIdx = {};
    dates.forEach(function (d, i) { dateIdx[d] = i; });
    function x(i) { return dates.length > 1 ? Lp + (i / (dates.length - 1)) * pw : Lp + pw / 2; }
    function y(v) { return Tp + (1 - (v - yLo) / (yHi - yLo)) * ph; }

    var s = '<svg class="cmp-svg" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="多股归一化收益对比折线图">';
    // horizontal grid + 0% baseline
    for (var g = 0; g <= 4; g++) {
      var val = yLo + (yHi - yLo) * (g / 4);
      var yy = y(val);
      s += '<line x1="' + Lp + '" x2="' + Rp + '" y1="' + yy.toFixed(1) + '" y2="' + yy.toFixed(1) + '" stroke="var(--border)" stroke-dasharray="2 3"/>';
      s += '<text x="' + (Lp - 6) + '" y="' + (yy + 3.5).toFixed(1) + '" text-anchor="end" font-size="10.5" fill="var(--text-3)">' + esc(fmtPct(val, 0)) + "</text>";
    }
    if (yLo < 0 && yHi > 0) {
      var y0 = y(0);
      s += '<line x1="' + Lp + '" x2="' + Rp + '" y1="' + y0.toFixed(1) + '" y2="' + y0.toFixed(1) + '" stroke="var(--text-3)" stroke-width="1" opacity="0.55"/>';
    }
    // series paths
    series.forEach(function (sr, k) {
      if (sr.pts.length < 2) return;
      var col = PALETTE[k % PALETTE.length];
      var d = sr.pts.map(function (p, i) {
        return (i === 0 ? "M" : "L") + x(dateIdx[p.d]).toFixed(1) + " " + y(p.v).toFixed(1);
      }).join("");
      s += '<path d="' + d + '" fill="none" stroke="' + col + '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>';
    });
    // date labels
    var lblCount = Math.min(5, dates.length);
    for (var li = 0; li < lblCount; li++) {
      var di = lblCount > 1 ? Math.round(li * (dates.length - 1) / (lblCount - 1)) : 0;
      var anchor = li === 0 ? "start" : li === lblCount - 1 ? "end" : "middle";
      s += '<text x="' + x(di).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="' + anchor + '" font-size="10.5" fill="var(--text-3)">' + esc(dates[di].slice(2).replace(/-/g, "/")) + "</text>";
    }
    // hover crosshair
    s += '<g class="cmp-hover" style="display:none">' +
      '<line class="cmp-vx" y1="' + Tp + '" y2="' + Bp + '" stroke="var(--text-2)" stroke-width="1" stroke-dasharray="3 3"/>' +
      series.map(function (_, k) {
        return '<circle class="cmp-dot" data-dot="' + k + '" r="3.5" fill="' + PALETTE[k % PALETTE.length] + '" stroke="var(--surface)" stroke-width="1.5" style="display:none"/>';
      }).join("") +
    "</g>";
    s += "</svg>";
    return s;
  }

  // ------------------------------------------------------------ presets & export
  var PRESETS = [
    { id: "watch", label: "自选前 3" },
    { id: "port", label: "持仓前 3" },
    { id: "ai", label: "AI / 芯片", tickers: ["NVDA", "AMD", "AVGO", "TSM"] },
    { id: "cloud", label: "美股云科技", tickers: ["MSFT", "GOOGL", "AMZN", "META"] }
  ];

  function applyPreset(presetId) {
    var list = [];
    if (presetId === "watch") {
      list = defaultSeedTickers();
      if (list.length < 2) return { ok: false, error: "自选股不足 2 只，无法应用该预设。" };
    } else if (presetId === "port") {
      if (window.StockPortfolio && typeof window.StockPortfolio.getAll === "function") {
        var hm = window.StockPortfolio.getAll() || {};
        var entries = Object.keys(hm).map(function (k) {
          var h = hm[k] || {};
          var nt = normTicker(h.ticker || k);
          var qty = isNum(h.shares) ? h.shares : 0;
          var cost = isNum(h.avgCost) ? h.avgCost : 0;
          return { tk: nt, val: qty > 0 && cost > 0 ? qty * cost : qty };
        }).filter(function (x) { return !!x.tk; });
        entries.sort(function (a, b) { return b.val - a.val; });
        entries.forEach(function (x) { if (list.length < 3 && list.indexOf(x.tk) < 0) list.push(x.tk); });
      }
      if (list.length < 2) return { ok: false, error: "持仓记录不足 2 只，无法应用持仓预设。" };
    } else {
      var found = PRESETS.filter(function (p) { return p.id === presetId; })[0];
      if (!found || !Array.isArray(found.tickers)) return { ok: false, error: "未知对比预设。" };
      found.tickers.forEach(function (t) {
        var nt = normTicker(t);
        if (nt && list.length < MAX_PEERS && list.indexOf(nt) < 0) list.push(nt);
      });
    }
    cmpState.tickers = list.slice(0, MAX_PEERS);
    saveState();
    return { ok: true, tickers: cmpState.tickers.slice() };
  }

  function buildReportRows(profiles, rangeKey) {
    var rObj = RANGE_MAP[rangeKey] || RANGE_MAP["6M"];
    return [
      {
        label: "最新价",
        vals: profiles.map(function (p) { return fmtPrice(p.price, p.currency); })
      },
      {
        label: "日涨跌",
        vals: profiles.map(function (p) { return fmtPct(p.dayPct); })
      },
      {
        label: "总市值(USD)",
        vals: profiles.map(function (p) {
          return isNum(p.mcapUsdB) ? ("$" + (p.mcapUsdB >= 1000 ? (p.mcapUsdB / 1000).toFixed(2) + "T" : p.mcapUsdB.toFixed(1) + "B")) : p.mcapLabel;
        })
      },
      {
        label: "市盈率 PE (TTM)",
        vals: profiles.map(function (p) { return isNum(p.peTtm) ? p.peTtm.toFixed(2) + "x" : "—"; })
      },
      {
        label: "预期市盈率 PE (Fwd)",
        vals: profiles.map(function (p) { return isNum(p.peFwd) ? p.peFwd.toFixed(2) + "x" : "—"; })
      },
      {
        label: "市净率 PB",
        vals: profiles.map(function (p) { return isNum(p.pb) ? p.pb.toFixed(2) + "x" : "—"; })
      },
      {
        label: "股息率",
        vals: profiles.map(function (p) { return isNum(p.divYield) ? p.divYield.toFixed(2) + "%" : "—"; })
      },
      {
        label: "最新季营收同比",
        vals: profiles.map(function (p) { return p.revYoYText || "—"; })
      },
      {
        label: "最新利润率",
        vals: profiles.map(function (p) { return isNum(p.margin) ? (p.margin.toFixed(1) + "% (" + p.marginCol + ")") : "—"; })
      },
      {
        label: "52周价格位置",
        vals: profiles.map(function (p) { return isNum(p.pos52) ? (p.pos52.toFixed(0) + "%") : "—"; })
      },
      {
        label: "区间累计收益(" + rObj.label + ")",
        vals: profiles.map(function (p) { return fmtPct(p.totalReturnPct); })
      },
      {
        label: "区间最大回撤",
        vals: profiles.map(function (p) { return fmtPct(p.maxDrawdownPct); })
      },
      {
        label: "年化波动率",
        vals: profiles.map(function (p) { return isNum(p.annVolPct) ? p.annVolPct.toFixed(1) + "%" : "—"; })
      },
      {
        label: "收益回撤比",
        vals: profiles.map(function (p) { return isNum(p.calmarRatio) ? p.calmarRatio.toFixed(2) : "—"; })
      }
    ];
  }

  function csvCell(v) {
    var s = String(v === null || v === undefined ? "" : v);
    return /[",\r\n]/.test(s) ? ('"' + s.replace(/"/g, '""') + '"') : s;
  }

  function exportCsv(profiles, corrData, rangeKey) {
    var list = Array.isArray(profiles) ? profiles : [];
    var rows = buildReportRows(list, rangeKey || cmpState.range);
    var lines = [];
    lines.push(["对比指标"].concat(list.map(function (p) { return p.name + " (" + p.ticker + ")"; })).map(csvCell).join(","));
    rows.forEach(function (r) {
      lines.push([r.label].concat(r.vals).map(csvCell).join(","));
    });
    if (corrData && Array.isArray(corrData.tickers) && corrData.tickers.length >= 2) {
      lines.push("");
      lines.push(["日收益相关性"].concat(corrData.tickers).map(csvCell).join(","));
      corrData.matrix.forEach(function (row, i) {
        lines.push([corrData.tickers[i]].concat(row.map(function (c) {
          return isNum(c.r) ? c.r.toFixed(2) : "—";
        })).map(csvCell).join(","));
      });
    }
    return lines.join("\n");
  }

  function exportMarkdown(profiles, corrData, rangeKey) {
    var list = Array.isArray(profiles) ? profiles : [];
    var rObj = RANGE_MAP[rangeKey || cmpState.range] || RANGE_MAP["6M"];
    var rows = buildReportRows(list, rObj.id);
    var mdCell = function (s) { return String(s === null || s === undefined ? "" : s).replace(/\|/g, "\\|"); };
    var out = [];
    out.push("# 多股横向对比（区间：" + rObj.label + "）");
    out.push("");
    out.push("| 对比指标 | " + list.map(function (p) { return mdCell(p.name + " (" + p.ticker + ")"); }).join(" | ") + " |");
    out.push("| --- | " + list.map(function () { return "---:"; }).join(" | ") + " |");
    rows.forEach(function (r) {
      out.push("| " + mdCell(r.label) + " | " + r.vals.map(mdCell).join(" | ") + " |");
    });
    if (corrData && Array.isArray(corrData.tickers) && corrData.tickers.length >= 2) {
      out.push("");
      out.push("## 日收益相关性矩阵");
      out.push("");
      out.push("| 标的 | " + corrData.tickers.map(mdCell).join(" | ") + " |");
      out.push("| --- | " + corrData.tickers.map(function () { return "---:"; }).join(" | ") + " |");
      corrData.matrix.forEach(function (row, i) {
        out.push("| " + mdCell(corrData.tickers[i]) + " | " + row.map(function (c) {
          return isNum(c.r) ? c.r.toFixed(2) : "—";
        }).join(" | ") + " |");
      });
    }
    return out.join("\n");
  }

  // ------------------------------------------------------------ modal & UI
  var modalEl = null;
  var modalMsg = { text: "", kind: "" };
  var cmpLastFocus = null;
  var lastNormData = null;
  var lastProfiles = [];
  var lastCorrData = null;

  function candidatePool() {
    var SD = window.StockDash;
    var list = [], seen = {};
    function push(tk, name) {
      var nt = normTicker(tk);
      if (!nt || seen[nt]) return;
      seen[nt] = true;
      list.push({ ticker: nt, name: name || nt });
    }
    if (SD && SD.state && Array.isArray(SD.state.stocks)) {
      SD.state.stocks.forEach(function (s) { push(s.ticker, s.name); });
    }
    if (SD && SD.baseStockMap) {
      var bm = SD.baseStockMap();
      Object.keys(bm).forEach(function (k) { push(k, bm[k].name); });
    }
    if (window.StockPortfolio && typeof window.StockPortfolio.getAll === "function") {
      var hm = window.StockPortfolio.getAll();
      Object.keys(hm).forEach(function (k) { push(k, hm[k].name); });
    }
    return list;
  }

  function bestIdxOf(values, mode) {
    var valid = [];
    values.forEach(function (v, i) {
      if (!isNum(v)) return;
      if (mode === "minPos" && v <= 0) return;
      valid.push({ v: v, i: i });
    });
    if (valid.length < 2) return -1;
    valid.sort(function (a, b) {
      return mode === "minPos" ? (a.v - b.v) : (b.v - a.v);
    });
    return valid[0].v === valid[1].v ? -1 : valid[0].i;
  }

  function renderMatrixTable(profiles) {
    if (profiles.length < 2) {
      return '<div class="pf-empty">请至少选择 2 只股票开始横向对比（最多 4 只）。</div>';
    }
    var headCols = profiles.map(function (p, k) {
      return '<th><button type="button" class="cmp-col-btn" data-cmp-open-stock="' + esc(p.ticker) + '">' +
        '<i class="cmp-sw" style="background:' + PALETTE[k % PALETTE.length] + '"></i>' +
        "<span>" + esc(p.name) + '</span><small class="muted">' + esc(p.ticker) + "</small></button></th>";
    }).join("");

    function rowHtml(label, cells, bestIdx) {
      return "<tr><th>" + esc(label) + "</th>" + cells.map(function (c, i) {
        return '<td class="' + (i === bestIdx ? "cmp-best" : "") + '">' + c + "</td>";
      }).join("") + "</tr>";
    }

    var rPrice = rowHtml("最新价 / 日涨跌", profiles.map(function (p) {
      return "<b>" + esc(fmtPrice(p.price, p.currency)) + '</b> <span class="' + pctClass(p.dayPct) + '">' + esc(fmtPct(p.dayPct)) + "</span>";
    }), -1);

    var rMcap = rowHtml("总市值（USD折算）", profiles.map(function (p) {
      var usdTxt = isNum(p.mcapUsdB) ? ("$" + (p.mcapUsdB >= 1000 ? (p.mcapUsdB / 1000).toFixed(2) + "T" : p.mcapUsdB.toFixed(1) + "B")) : "—";
      return "<b>" + esc(usdTxt) + '</b><div class="muted small">' + esc(p.mcapLabel) + "</div>";
    }), bestIdxOf(profiles.map(function (p) { return p.mcapUsdB; }), "max"));

    var rPe = rowHtml("市盈率 PE (TTM)", profiles.map(function (p) {
      return isNum(p.peTtm) ? p.peTtm.toFixed(2) + "x" : "—";
    }), bestIdxOf(profiles.map(function (p) { return p.peTtm; }), "minPos"));

    var rPeFwd = rowHtml("预期市盈率 PE (Fwd)", profiles.map(function (p) {
      return isNum(p.peFwd) ? p.peFwd.toFixed(2) + "x" : "—";
    }), bestIdxOf(profiles.map(function (p) { return p.peFwd; }), "minPos"));

    var rPb = rowHtml("市净率 PB", profiles.map(function (p) {
      return isNum(p.pb) ? p.pb.toFixed(2) + "x" : "—";
    }), bestIdxOf(profiles.map(function (p) { return p.pb; }), "minPos"));

    var rDiv = rowHtml("股息率", profiles.map(function (p) {
      return isNum(p.divYield) ? p.divYield.toFixed(2) + "%" : "—";
    }), bestIdxOf(profiles.map(function (p) { return p.divYield; }), "max"));

    var rRev = rowHtml("最新季营收同比", profiles.map(function (p) {
      return '<span class="' + pctClass(p.revYoYNum) + '">' + esc(p.revYoYText) + "</span>";
    }), bestIdxOf(profiles.map(function (p) { return p.revYoYNum; }), "max"));

    var rMargin = rowHtml("最新利润率", profiles.map(function (p) {
      return isNum(p.margin) ? (p.margin.toFixed(1) + '% <span class="muted small">' + esc(p.marginCol) + "</span>") : "—";
    }), bestIdxOf(profiles.map(function (p) { return p.margin; }), "max"));

    var r52w = rowHtml("52 周价格位置", profiles.map(function (p) {
      if (!isNum(p.pos52)) return "—";
      return '<div class="cmp-52w"><div class="cmp-52w-bar"><i style="left:' + p.pos52.toFixed(1) + '%"></i></div>' +
        '<div class="muted small">' + esc(fmtPrice(p.lo52, p.currency)) + " ~ " + esc(fmtPrice(p.hi52, p.currency)) + " (" + p.pos52.toFixed(0) + "%)</div></div>";
    }), -1);

    var rRet = rowHtml("区间累计收益 (" + esc(RANGE_MAP[cmpState.range].label) + ")", profiles.map(function (p) {
      return '<b class="' + pctClass(p.totalReturnPct) + '">' + esc(fmtPct(p.totalReturnPct)) + "</b>";
    }), bestIdxOf(profiles.map(function (p) { return p.totalReturnPct; }), "max"));

    var rDd = rowHtml("区间最大回撤", profiles.map(function (p) {
      return isNum(p.maxDrawdownPct) ? '<span class="down">' + esc(fmtPct(p.maxDrawdownPct)) + "</span>" : "—";
    }), bestIdxOf(profiles.map(function (p) { return p.maxDrawdownPct; }), "max")); // 越接近 0 抗跌越强

    var rVol = rowHtml("年化波动率", profiles.map(function (p) {
      return isNum(p.annVolPct) ? p.annVolPct.toFixed(1) + "%" : "—";
    }), bestIdxOf(profiles.map(function (p) { return p.annVolPct; }), "minPos"));

    var rCalmar = rowHtml("收益回撤比", profiles.map(function (p) {
      if (!isNum(p.calmarRatio)) return "—";
      return '<b class="' + pctClass(p.calmarRatio) + '">' + p.calmarRatio.toFixed(2) + "</b>";
    }), bestIdxOf(profiles.map(function (p) { return p.calmarRatio; }), "max"));

    return '<div class="table-wrap cmp-table-wrap"><table class="cmp-table"><thead><tr><th>对比指标</th>' + headCols + "</tr></thead><tbody>" +
      rPrice + rMcap + rPe + rPeFwd + rPb + rDiv + rRev + rMargin + r52w + rRet + rDd + rVol + rCalmar +
      "</tbody></table></div>";
  }

  function renderCorrelationMatrix(corrData) {
    if (!corrData || !Array.isArray(corrData.tickers) || corrData.tickers.length < 2) return "";
    var pairs = [];
    for (var i = 0; i < corrData.matrix.length; i++) {
      for (var j = i + 1; j < corrData.matrix[i].length; j++) {
        var cell = corrData.matrix[i][j];
        if (cell && isNum(cell.r)) pairs.push({ a: corrData.tickers[i], b: corrData.tickers[j], r: cell.r, n: cell.n });
      }
    }
    var hint = "共同交易日样本不足 5 日，暂无法计算相关性。";
    if (pairs.length) {
      var sum = 0;
      pairs.forEach(function (p) { sum += p.r; });
      var avg = sum / pairs.length;
      if (avg >= 0.7) hint = "组合平均相关性 " + avg.toFixed(2) + "（偏高，驱动因子高度同向，分散效果有限）。";
      else if (avg <= 0.3) hint = "组合平均相关性 " + avg.toFixed(2) + "（较低，跨市场/跨行业风险分散效果较好）。";
      else hint = "组合平均相关性 " + avg.toFixed(2) + "（中等相关，具备一定分散配置价值）。";
    }
    var head = "<tr><th>日收益相关性</th>" + corrData.tickers.map(function (tk, k) {
      return '<th><i class="cmp-sw" style="background:' + PALETTE[k % PALETTE.length] + '"></i>' + esc(tk) + "</th>";
    }).join("") + "</tr>";
    var body = corrData.matrix.map(function (row, rIdx) {
      var tds = row.map(function (c, cIdx) {
        if (rIdx === cIdx) return '<td class="cmp-corr-cell is-diag">1.00</td>';
        if (!c || !isNum(c.r)) return '<td class="cmp-corr-cell muted">—</td>';
        var cls = c.r >= 0.7 ? "is-high" : (c.r <= 0.3 ? "is-low" : "is-mid");
        return '<td class="cmp-corr-cell ' + cls + '" title="共同交易日 ' + c.n + ' 天">' + c.r.toFixed(2) + "</td>";
      }).join("");
      return "<tr><th>" + esc(corrData.names[rIdx]) + ' <small class="muted">' + esc(corrData.tickers[rIdx]) + "</small></th>" + tds + "</tr>";
    }).join("");
    return '<div class="cmp-corr-wrap">' +
      '<div class="cmp-corr-head"><b>日收益率相关性矩阵</b><span class="muted small">' + esc(hint) + "</span></div>" +
      '<div class="table-wrap"><table class="cmp-corr-table"><thead>' + head + "</thead><tbody>" + body + "</tbody></table></div>" +
    "</div>";
  }

  function bindChartHover(svg, normData) {
    if (!svg || !normData || !normData.dates.length) return;
    var hoverG = svg.querySelector(".cmp-hover");
    var vx = hoverG ? hoverG.querySelector(".cmp-vx") : null;
    var readout = modalEl ? modalEl.querySelector("#cmp-readout") : null;
    if (!hoverG || !vx || !readout) return;
    var dates = normData.dates;
    var series = normData.series;
    var W = 680, H = 230, Lp = 48, Rp = W - 14, Tp = 14, Bp = H - 28;
    var pw = Rp - Lp, ph = Bp - Tp;
    var lo = 0, hi = 0;
    series.forEach(function (sr) { sr.pts.forEach(function (p) { if (p.v < lo) lo = p.v; if (p.v > hi) hi = p.v; }); });
    if (hi - lo < 4) { hi += 2; lo -= 2; }
    var pad = (hi - lo) * 0.12;
    var yLo = lo - pad, yHi = hi + pad;
    function x(i) { return dates.length > 1 ? Lp + (i / (dates.length - 1)) * pw : Lp + pw / 2; }
    function y(v) { return Tp + (1 - (v - yLo) / (yHi - yLo)) * ph; }

    function paintIdx(di) {
      if (di < 0 || di >= dates.length) {
        hoverG.style.display = "none";
        readout.innerHTML = '<span class="muted small">悬停或拖动折线图查看逐日归一化涨跌幅与收盘价对比（起点归零 0.0%，休市日自动沿用前值）。</span>';
        return;
      }
      var d = dates[di];
      var cx = x(di);
      hoverG.style.display = "";
      vx.setAttribute("x1", cx.toFixed(1));
      vx.setAttribute("x2", cx.toFixed(1));
      var parts = ['<span class="cmp-rd-date">' + esc(d) + "</span>"];
      series.forEach(function (sr, k) {
        var exact = sr.byDate[d];
        var pt = exact || (sr.carryByDate && sr.carryByDate[d]);
        var dot = hoverG.querySelector('[data-dot="' + k + '"]');
        if (pt) {
          if (dot) {
            dot.style.display = "";
            dot.setAttribute("cx", cx.toFixed(1));
            dot.setAttribute("cy", y(pt.v).toFixed(1));
            dot.setAttribute("opacity", pt.carried ? "0.5" : "1");
          }
          var priceTag = isNum(pt.c) ? (" " + fmtPrice(pt.c, sr.currency)) : "";
          var carryTag = pt.carried ? ' <small class="muted">(休市沿用)</small>' : "";
          parts.push('<span class="cmp-rd-item"><i class="cmp-sw" style="background:' + PALETTE[k % PALETTE.length] + '"></i>' +
            esc(sr.name) + ' <b class="' + pctClass(pt.v) + '">' + esc(fmtPct(pt.v)) + "</b>" +
            '<span class="muted small">' + esc(priceTag) + "</span>" + carryTag + "</span>");
        } else if (dot) {
          dot.style.display = "none";
        }
      });
      readout.innerHTML = parts.join("");
    }

    function idxFromClientX(clientX) {
      var rect = svg.getBoundingClientRect();
      if (!rect || !rect.width) return -1;
      var sx = (clientX - rect.left) * (W / rect.width);
      var ratio = (sx - Lp) / pw;
      return Math.max(0, Math.min(dates.length - 1, Math.round(ratio * (dates.length - 1))));
    }
    svg.addEventListener("mousemove", function (e) { paintIdx(idxFromClientX(e.clientX)); });
    svg.addEventListener("mouseleave", function () { paintIdx(-1); });
    svg.addEventListener("touchmove", function (e) {
      if (e.touches && e.touches[0]) paintIdx(idxFromClientX(e.touches[0].clientX));
    }, { passive: true });
  }

  function triggerCsvDownload() {
    if (!lastProfiles.length || typeof Blob === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      modalMsg = { text: "当前环境不支持文件下载。", kind: "err" };
      renderModal();
      return;
    }
    var csv = "\ufeff" + exportCsv(lastProfiles, lastCorrData, cmpState.range);
    var blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    var stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    a.href = url;
    a.download = "stock-compare-" + cmpState.range.toLowerCase() + "-" + stamp + ".csv";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    modalMsg = { text: "已导出 CSV 对比报告。", kind: "ok" };
    renderModal();
  }

  function triggerMdCopy() {
    if (!lastProfiles.length) return;
    var md = exportMarkdown(lastProfiles, lastCorrData, cmpState.range);
    var done = function (ok) {
      modalMsg = ok
        ? { text: "已复制 Markdown 对比报告到剪贴板。", kind: "ok" }
        : { text: "剪贴板不可用，请使用 CSV 导出。", kind: "err" };
      renderModal();
    };
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      navigator.clipboard.writeText(md).then(function () { done(true); }).catch(function () { done(false); });
    } else {
      done(false);
    }
  }

  function ensureModal() {
    if (modalEl) return modalEl;
    modalEl = document.createElement("div");
    modalEl.className = "earn-modal cmp-modal";
    modalEl.id = "cmp-modal";
    modalEl.hidden = true;
    document.body.appendChild(modalEl);

    modalEl.addEventListener("click", function (e) {
      if (e.target.hasAttribute("data-cmp-close") || e.target.closest("[data-cmp-close]")) {
        closeModal();
        return;
      }
      var rmBtn = e.target.closest("[data-cmp-rm]");
      if (rmBtn) {
        remove(rmBtn.getAttribute("data-cmp-rm"));
        modalMsg = { text: "", kind: "" };
        renderModal();
        if (window.StockDash && window.StockDash.render) window.StockDash.render();
        return;
      }
      var pickBtn = e.target.closest("[data-cmp-pick]");
      if (pickBtn) {
        var r = add(pickBtn.getAttribute("data-cmp-pick"));
        modalMsg = r.ok ? { text: "", kind: "" } : { text: r.error, kind: "err" };
        if (r.ok) ensureCompareData();
        renderModal();
        if (window.StockDash && window.StockDash.render) window.StockDash.render();
        return;
      }
      var presetBtn = e.target.closest("[data-cmp-preset]");
      if (presetBtn) {
        var pr = applyPreset(presetBtn.getAttribute("data-cmp-preset"));
        modalMsg = pr.ok ? { text: "", kind: "" } : { text: pr.error, kind: "err" };
        if (pr.ok) ensureCompareData();
        renderModal();
        if (window.StockDash && window.StockDash.render) window.StockDash.render();
        return;
      }
      var expBtn = e.target.closest("[data-cmp-export]");
      if (expBtn) {
        var kind = expBtn.getAttribute("data-cmp-export");
        if (kind === "csv") triggerCsvDownload();
        else if (kind === "md") triggerMdCopy();
        return;
      }
      var rngBtn = e.target.closest("[data-cmp-range]");
      if (rngBtn) {
        var rk = rngBtn.getAttribute("data-cmp-range");
        if (RANGE_MAP[rk]) {
          cmpState.range = rk;
          saveState();
          renderModal();
        }
        return;
      }
      var openStockBtn = e.target.closest("[data-cmp-open-stock]");
      if (openStockBtn) {
        var tk = normTicker(openStockBtn.getAttribute("data-cmp-open-stock"));
        closeModal();
        var SD = window.StockDash;
        if (tk && SD) {
          if (SD.findStock && SD.findStock(tk) && SD.openStock) SD.openStock(tk);
          else if (window.StockDashHooks && window.StockDashHooks.openPreview) window.StockDashHooks.openPreview(tk, tk);
        }
      }
    });

    modalEl.addEventListener("submit", function (e) {
      if (!e.target || e.target.id !== "cmp-add-form") return;
      e.preventDefault();
      var inp = modalEl.querySelector("#cmp-add-input");
      var raw = inp ? inp.value : "";
      var res = add(raw);
      if (!res.ok) {
        modalMsg = { text: res.error, kind: "err" };
        renderModal();
        return;
      }
      modalMsg = { text: "", kind: "" };
      ensureCompareData();
      renderModal();
      if (window.StockDash && window.StockDash.render) window.StockDash.render();
    });

    document.addEventListener("keydown", function (e) {
      if (!modalEl || modalEl.hidden) return;
      if (window.StockDash && window.StockDash.handleModalKeydown) {
        window.StockDash.handleModalKeydown(modalEl, e, closeModal);
      } else if (e.key === "Escape") {
        closeModal();
      }
    });
    return modalEl;
  }

  function renderModal() {
    var m = ensureModal();
    var tks = cmpState.tickers.slice();
    var seriesInputs = tks.map(function (tk) {
      var s = findKnownStock(tk);
      var gk = gtKeyFor(tk);
      var tq = gk && quoteCache[gk] ? quoteCache[gk].data : null;
      return {
        ticker: tk,
        name: (s && s.name) || (tq && tq.name) || tk,
        currency: inferCurrency(tk, (s && s.currency) || (tq && tq.currency)),
        bars: (barsCache[tk] && barsCache[tk].bars) || []
      };
    });
    lastNormData = buildNormalizedSeries(seriesInputs, cmpState.range);
    lastProfiles = tks.map(function (tk, i) { return buildPeerProfile(tk, lastNormData.series[i]); });
    lastCorrData = tks.length >= 2 ? computeCorrelationMatrix(lastNormData.series) : null;
    var profiles = lastProfiles;

    var msgCls = modalMsg.kind === "err" ? "is-err" : "is-ok";
    var msgHtml = '<div id="cmp-msg" class="wl-msg ' + msgCls + '" role="status"' + (modalMsg.text ? "" : " hidden") + ">" + esc(modalMsg.text) + "</div>";

    var selectedHtml = tks.map(function (tk, k) {
      var p = profiles[k];
      return '<span class="cmp-chip"><i class="cmp-sw" style="background:' + PALETTE[k % PALETTE.length] + '"></i>' +
        "<b>" + esc(p.name) + "</b> <small>" + esc(tk) + "</small>" +
        '<button type="button" class="cmp-chip-x" data-cmp-rm="' + esc(tk) + '" aria-label="移除 ' + esc(tk) + '">×</button></span>';
    }).join("");

    var presetHtml = PRESETS.map(function (p) {
      return '<button type="button" class="btn pf-btn-sm cmp-preset-btn" data-cmp-preset="' + esc(p.id) + '">' + esc(p.label) + "</button>";
    }).join("");

    var poolHtml = candidatePool().filter(function (c) { return tks.indexOf(c.ticker) < 0; }).slice(0, 12).map(function (c) {
      return '<button type="button" class="btn pf-btn-sm cmp-cand" data-cmp-pick="' + esc(c.ticker) + '"' + (tks.length >= MAX_PEERS ? " disabled" : "") + ">+ " + esc(c.name) + " " + esc(c.ticker) + "</button>";
    }).join("");

    var rangeSeg = '<div class="seg" role="group" aria-label="对比时间区间">' + RANGES.map(function (r) {
      return '<button type="button" data-cmp-range="' + r.id + '" aria-pressed="' + (r.id === cmpState.range) + '">' + esc(r.label) + "</button>";
    }).join("") + "</div>";

    var exportBar = tks.length >= 2
      ? '<div class="cmp-export-bar">' +
          '<button type="button" class="btn pf-btn-sm" data-cmp-export="csv">导出 CSV</button>' +
          '<button type="button" class="btn pf-btn-sm" data-cmp-export="md">复制 Markdown</button>' +
        "</div>"
      : "";

    var legendHtml = profiles.map(function (p, k) {
      var loading = barsCache[p.ticker] && barsCache[p.ticker].loading;
      return '<span class="cmp-leg-item"><i class="cmp-sw" style="background:' + PALETTE[k % PALETTE.length] + '"></i>' +
        esc(p.name) + " " +
        (loading ? '<span class="muted small">加载中…</span>' : ('<b class="' + pctClass(p.totalReturnPct) + '">' + esc(fmtPct(p.totalReturnPct)) + "</b>")) +
      "</span>";
    }).join("");

    m.innerHTML = '<div class="em-backdrop" data-cmp-close="1"></div>' +
      '<div class="em-dialog cmp-dialog" role="dialog" aria-modal="true" aria-label="多股横向对比">' +
        '<div class="em-head">' +
          '<div><h3>多股横向对比（' + tks.length + "/" + MAX_PEERS + '）</h3>' +
            '<div class="muted small">支持美股、港股、A 股与韩股跨市场比对 · 统一日历窗口归一化走势 + 估值风险相关性矩阵</div></div>' +
          '<div class="cmp-head-act">' + exportBar + '<button type="button" class="em-close" data-cmp-close="1" aria-label="关闭">✕</button></div>' +
        "</div>" +
        '<div class="em-body cmp-body">' +
          msgHtml +
          '<div class="cmp-picker">' +
            '<div class="cmp-selected">' + (selectedHtml || '<span class="muted small">暂未选择对比标的</span>') + "</div>" +
            '<form id="cmp-add-form" class="cmp-add-form">' +
              '<input id="cmp-add-input" class="pf-input cmp-add-input" type="text" placeholder="输入代码加入（如 AAPL / 0700.HK / 600519）"' + (tks.length >= MAX_PEERS ? " disabled" : "") + ">" +
              '<button type="submit" class="btn"' + (tks.length >= MAX_PEERS ? " disabled" : "") + ">+ 加入</button>" +
            "</form>" +
            '<div class="cmp-presets"><span class="muted small">一键预设：</span>' + presetHtml + "</div>" +
            (poolHtml ? '<div class="cmp-cands"><span class="muted small">快捷添加：</span>' + poolHtml + "</div>" : "") +
          "</div>" +
          (tks.length >= 2 ? (
            '<div class="cmp-chart-box">' +
              '<div class="cmp-chart-head">' +
                '<div class="cmp-legend">' + legendHtml + "</div>" +
                rangeSeg +
              "</div>" +
              '<div id="cmp-readout" class="cmp-readout"><span class="muted small">悬停或拖动折线图查看逐日归一化涨跌幅与收盘价对比（起点归零 0.0%，休市日自动沿用前值）。</span></div>' +
              renderChartSvg(lastNormData) +
            "</div>"
          ) : "") +
          renderMatrixTable(profiles) +
          (lastCorrData ? renderCorrelationMatrix(lastCorrData) : "") +
          '<div class="muted small cmp-note">注：走势曲线基于真实前复权日 K 线按统一自然日窗口对齐并在窗口首日归零；估值与盈利指标来自本地财报档案、筛选器缓存与腾讯公开行情，无数据时显示 —；标亮单元格为当前对比组领先项。</div>' +
        "</div>" +
      "</div>";

    var svg = m.querySelector(".cmp-svg");
    if (svg) bindChartHover(svg, lastNormData);
  }

  function open(initialTicker) {
    cmpLastFocus = document.activeElement;
    modalMsg = { text: "", kind: "" };
    if (initialTicker) {
      var res = add(initialTicker);
      if (!res.ok) modalMsg = { text: res.error, kind: "err" };
    }
    ensureSeeded();
    renderModal();
    modalEl.hidden = false;
    document.documentElement.classList.add("earn-lock");
    ensureCompareData();
    var cls = modalEl.querySelector(".em-close");
    if (cls) setTimeout(function () { cls.focus(); }, 20);
  }

  function closeModal() {
    if (!modalEl || modalEl.hidden) return;
    modalEl.hidden = true;
    if (!document.querySelector(".earn-modal:not([hidden])")) document.documentElement.classList.remove("earn-lock");
    if (cmpLastFocus && cmpLastFocus.focus) try { cmpLastFocus.focus({ preventScroll: true }); } catch (e) {}
    cmpLastFocus = null;
  }

  function renderOverviewBtn() {
    var cnt = cmpState.tickers.length;
    return '<button type="button" class="btn" data-cmp-open="">⚖ 多股对比' + (cnt ? " (" + cnt + ")" : "") + "</button>";
  }

  function renderStockActionBtn(s) {
    if (!s || !s.ticker) return "";
    var nt = normTicker(s.ticker);
    var inCmp = has(nt);
    return '<button type="button" class="btn' + (inCmp ? " cmp-in-btn" : "") + '" data-cmp-open="' + esc(nt) + '">' + (inCmp ? "✓ 对比中" : "⚖ 对比") + "</button>";
  }

  document.addEventListener("click", function (e) {
    var btn = e.target && e.target.closest ? e.target.closest("[data-cmp-open]") : null;
    if (!btn) return;
    e.stopPropagation();
    open(btn.getAttribute("data-cmp-open") || "");
  });

  window.StockCompare = {
    open: open,
    close: closeModal,
    getList: getList,
    has: has,
    add: add,
    remove: remove,
    toggle: toggle,
    applyPreset: applyPreset,
    renderOverviewBtn: renderOverviewBtn,
    renderStockActionBtn: renderStockActionBtn,
    normTicker: normTicker,
    parseTencentCompare: parseTencentCompare,
    buildNormalizedSeries: buildNormalizedSeries,
    computeCorrelationMatrix: computeCorrelationMatrix,
    buildPeerProfile: buildPeerProfile,
    exportCsv: exportCsv,
    exportMarkdown: exportMarkdown,
    RANGES: RANGES
  };
})();
