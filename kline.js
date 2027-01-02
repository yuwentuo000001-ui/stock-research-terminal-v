/* 交互 K 线（原生绘制，零遮挡）。供 app.js 追踪股票与 search.js 搜索股票共用。
 *
 * 布局：顶部独立读数栏（HTML，位于图表之外）→ 工具条（日K/周K/月K、区间、主图指标、副图指标）→ 主图指标读数条 → 价格区 → 分隔带（副图指标读数）→ 副图区（成交量/MACD/RSI）→ 日期轴。
 * 任何图例、读数、标签都不绘制在 K 线之上。
 * 交互：鼠标悬停/拖动、手指横向拖动或按住约 120ms 后逐根吸附；每切换一根 K 线触发一次轻微震动（支持的浏览器）与视觉吸附反馈。
 * 数据：美股/港股来自腾讯证券公开 K 线（HTTPS，允许跨域）；追踪股票在接口不可用时回退到 data/stocks.json 中每日更新的日 K（ohlcv）。
 */
(function () {
  "use strict";

  var cache = {};      // key -> Promise<bars>
  var pref = { period: "day", range: "6M" };
  try {
    var saved = JSON.parse(localStorage.getItem("stockdash.klinePref") || "null");
    if (saved && (saved.period === "day" || saved.period === "week" || saved.period === "month")) pref.period = saved.period;
    if (saved && ["1M", "3M", "6M", "1Y"].indexOf(saved.range) >= 0) pref.range = saved.range;
  } catch (e) {}
  function savePref() { try { localStorage.setItem("stockdash.klinePref", JSON.stringify(pref)); } catch (e) {} }

  var indPref = { overlay: "MA", sub: "VOL", showCost: true, showEvents: true, showPlan: true, showTrades: true };
  try {
    var savedInd = JSON.parse(localStorage.getItem("stockdash.kline.ind.v1") || "null");
    if (savedInd && ["MA", "BOLL", "NONE"].indexOf(savedInd.overlay) >= 0) indPref.overlay = savedInd.overlay;
    if (savedInd && ["VOL", "MACD", "RSI", "RS"].indexOf(savedInd.sub) >= 0) indPref.sub = savedInd.sub;
    if (savedInd && typeof savedInd.showCost === "boolean") indPref.showCost = savedInd.showCost;
    if (savedInd && typeof savedInd.showEvents === "boolean") indPref.showEvents = savedInd.showEvents;
    if (savedInd && typeof savedInd.showPlan === "boolean") indPref.showPlan = savedInd.showPlan;
    if (savedInd && typeof savedInd.showTrades === "boolean") indPref.showTrades = savedInd.showTrades;
  } catch (e) {}
  function saveIndPref() { try { localStorage.setItem("stockdash.kline.ind.v1", JSON.stringify(indPref)); } catch (e) {} }

  function esc(s) {
    return String(s === null || s === undefined ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function isNum(v) { return typeof v === "number" && isFinite(v); }
  function cssVar(n) { return getComputedStyle(document.documentElement).getPropertyValue(n).trim(); }
  function prefix(cur) { return cur === "HKD" ? "HK$" : cur === "KRW" ? "₩" : cur === "CNY" ? "¥" : "$"; }
  function fmtP(v, cur) {
    if (!isNum(v)) return "—";
    if (cur === "KRW") return "₩" + Math.round(v).toLocaleString("en-US");
    return prefix(cur) + v.toFixed(v < 1 ? 3 : 2);
  }
  function fmtAxis(v, cur) {
    if (!isNum(v)) return "";
    if (cur === "KRW") return Math.abs(v) >= 10000 ? (v / 10000).toFixed(Math.abs(v) >= 1e6 ? 0 : 1) + "万" : String(Math.round(v));
    if (Math.abs(v) >= 1000) return v.toFixed(0);
    if (Math.abs(v) >= 100) return v.toFixed(1);
    return v.toFixed(2);
  }
  function fmtIndPrice(v, cur) {
    if (!isNum(v)) return "—";
    if (cur === "KRW") return Math.abs(v) >= 10000 ? (v / 10000).toFixed(1) + "万" : Math.round(v).toLocaleString("en-US");
    if (Math.abs(v) >= 1000) return v.toFixed(1);
    return v.toFixed(Math.abs(v) < 1 ? 3 : 2);
  }
  function fmtMacd(v, cur) {
    if (!isNum(v)) return "—";
    if (cur === "KRW" && Math.abs(v) >= 10000) return (v > 0 ? "+" : "") + (v / 10000).toFixed(1) + "万";
    var dec = cur === "KRW" ? 0 : Math.abs(v) >= 100 ? 1 : 2;
    return v.toFixed(dec);
  }
  function fmtMacdSigned(v, cur) {
    if (!isNum(v)) return "—";
    var s = fmtMacd(v, cur);
    return v > 0 && s.charAt(0) !== "+" ? "+" + s : s;
  }
  function fmtRsi(v) {
    if (!isNum(v)) return "—";
    return v.toFixed(1);
  }
  function fmtPct(v) {
    if (!isNum(v)) return "—";
    return (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(2) + "%";
  }
  function fmtChg(v, cur) {
    if (!isNum(v)) return "";
    var a = cur === "KRW" ? Math.round(Math.abs(v)).toLocaleString("en-US") : Math.abs(v).toFixed(2);
    return (v > 0 ? "+" : v < 0 ? "−" : "") + a;
  }
  function cls(v) { return !isNum(v) || v === 0 ? "" : v > 0 ? "up" : "down"; }
  function fmtPlain(v, cur) {
    if (!isNum(v)) return "—";
    if (cur === "KRW") return Math.round(v).toLocaleString("en-US");
    return v.toFixed(v < 1 ? 3 : 2);
  }
  function fmtVol(v) {
    if (!isNum(v) || v <= 0) return "—";
    if (v >= 1e8) return (v / 1e8).toFixed(2) + " 亿";
    if (v >= 1e4) return (v / 1e4).toFixed(1) + " 万";
    return String(Math.round(v));
  }
  function fmtVolAxis(v) {
    if (!isNum(v) || v <= 0) return "0";
    if (v >= 1e8) return (v / 1e8).toFixed(1) + "亿";
    if (v >= 1e4) return (v / 1e4).toFixed(0) + "万";
    return String(Math.round(v));
  }
  function fmtD(d) { var p = String(d).split("-"); return p.length === 3 ? p[0] + "/" + p[1] + "/" + p[2] : d; }

  // ------------------------------------------------------------ data
  function normalizeBars(rows) {
    var out = [];
    (rows || []).forEach(function (b) {
      var bar;
      if (Array.isArray(b)) bar = { d: String(b[0]), o: +b[1], h: +b[2], l: +b[3], c: +b[4], v: +b[5] };
      else bar = { d: String(b.d), o: +b.o, h: +b.h, l: +b.l, c: +b.c, v: +b.v };
      if (!isFinite(bar.c) || bar.c <= 0) return;
      if (!isFinite(bar.o) || bar.o <= 0) bar.o = bar.c;
      if (!isFinite(bar.h) || bar.h <= 0) bar.h = Math.max(bar.o, bar.c);
      if (!isFinite(bar.l) || bar.l <= 0) bar.l = Math.min(bar.o, bar.c);
      bar.h = Math.max(bar.h, bar.o, bar.c);
      bar.l = Math.min(bar.l, bar.o, bar.c);
      if (!isFinite(bar.v)) bar.v = 0;
      out.push(bar);
    });
    return out;
  }

  function weeklyFromDaily(daily) {
    var out = [], cur = null, key = null;
    daily.forEach(function (b) {
      var dt = new Date(b.d + "T00:00:00Z");
      if (isNaN(dt.getTime())) return;
      var day = (dt.getUTCDay() + 6) % 7;
      var monday = new Date(dt.getTime() - day * 86400000).toISOString().slice(0, 10);
      if (monday !== key) {
        if (cur) out.push(cur);
        key = monday;
        cur = { d: b.d, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v };
      } else {
        cur.d = b.d; cur.h = Math.max(cur.h, b.h); cur.l = Math.min(cur.l, b.l); cur.c = b.c; cur.v += b.v;
      }
    });
    if (cur) out.push(cur);
    return out;
  }

  function monthlyFromDaily(daily) {
    var out = [], cur = null, key = null;
    daily.forEach(function (b) {
      var ym = String(b.d || "").slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(ym)) return;
      if (ym !== key) {
        if (cur) out.push(cur);
        key = ym;
        cur = { d: b.d, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v };
      } else {
        cur.d = b.d; cur.h = Math.max(cur.h, b.h); cur.l = Math.min(cur.l, b.l); cur.c = b.c; cur.v += b.v;
      }
    });
    if (cur) out.push(cur);
    return out;
  }

  // ------------------------------------------------------------ indicators (pure math from real OHLCV)
  function computeIndicators(bars) {
    var n = bars.length;
    var closes = new Array(n);
    for (var i = 0; i < n; i++) closes[i] = bars[i].c;

    function calcSma(period) {
      var out = new Array(n);
      var sum = 0;
      for (var i = 0; i < n; i++) {
        sum += closes[i];
        if (i >= period) sum -= closes[i - period];
        out[i] = i + 1 >= period ? sum / period : null;
      }
      return out;
    }

    var ma5 = calcSma(5);
    var ma20 = calcSma(20);
    var ma60 = calcSma(60);

    // BOLL(20, 2)
    var bollMid = ma20;
    var bollUp = new Array(n);
    var bollDn = new Array(n);
    for (var i = 0; i < n; i++) {
      if (i < 19 || !isNum(bollMid[i])) {
        bollUp[i] = null; bollDn[i] = null;
      } else {
        var m = bollMid[i], sq = 0;
        for (var k = i - 19; k <= i; k++) {
          var diff = closes[k] - m;
          sq += diff * diff;
        }
        var sd = Math.sqrt(sq / 20);
        bollUp[i] = m + 2 * sd;
        bollDn[i] = m - 2 * sd;
      }
    }

    // MACD(12, 26, 9)
    var dif = new Array(n), dea = new Array(n), macdBar = new Array(n);
    var k12 = 2 / 13, k26 = 2 / 27, k9 = 2 / 10;
    var e12 = n ? closes[0] : 0, e26 = n ? closes[0] : 0, e9 = 0;
    for (var i = 0; i < n; i++) {
      if (i === 0) {
        e12 = closes[0]; e26 = closes[0];
        dif[0] = 0; e9 = 0; dea[0] = 0; macdBar[0] = 0;
      } else {
        e12 = closes[i] * k12 + e12 * (1 - k12);
        e26 = closes[i] * k26 + e26 * (1 - k26);
        dif[i] = e12 - e26;
        e9 = dif[i] * k9 + e9 * (1 - k9);
        dea[i] = e9;
        macdBar[i] = 2 * (dif[i] - dea[i]);
      }
    }

    // Wilder RSI(6, 12, 24)
    function calcRsi(period) {
      var out = new Array(n);
      for (var i = 0; i < n; i++) out[i] = null;
      if (n <= period) return out;
      var gainSum = 0, lossSum = 0;
      for (var i = 1; i <= period; i++) {
        var ch = closes[i] - closes[i - 1];
        if (ch > 0) gainSum += ch;
        else lossSum -= ch;
      }
      var avgG = gainSum / period, avgL = lossSum / period;
      out[period] = avgL === 0 ? (avgG === 0 ? 50 : 100) : 100 - 100 / (1 + avgG / avgL);
      for (var i = period + 1; i < n; i++) {
        var ch = closes[i] - closes[i - 1];
        var g = ch > 0 ? ch : 0, l = ch < 0 ? -ch : 0;
        avgG = (avgG * (period - 1) + g) / period;
        avgL = (avgL * (period - 1) + l) / period;
        out[i] = avgL === 0 ? (avgG === 0 ? 50 : 100) : 100 - 100 / (1 + avgG / avgL);
      }
      return out;
    }

    return {
      ma5: ma5, ma20: ma20, ma60: ma60,
      bollUp: bollUp, bollMid: bollMid, bollDn: bollDn,
      dif: dif, dea: dea, macdBar: macdBar,
      rsi6: calcRsi(6), rsi12: calcRsi(12), rsi24: calcRsi(24)
    };
  }

  var FETCH_TIMEOUT_MS = 10000;
  var CACHE_TTL_MS = 5 * 60 * 1000;

  function fetchWithTimeout(url, parseBody) {
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = null;
    var timeout = new Promise(function (_, rej) {
      timer = setTimeout(function () { if (ctrl) ctrl.abort(); rej(new Error("请求超时")); }, FETCH_TIMEOUT_MS);
    });
    var opts = ctrl ? { signal: ctrl.signal, cache: "no-store" } : { cache: "no-store" };
    var req = fetch(url, opts).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return parseBody ? parseBody(r) : r;
    });
    return Promise.race([req, timeout]).then(
      function (d) { clearTimeout(timer); return d; },
      function (e) { clearTimeout(timer); throw e; }
    );
  }
  function fetchJson(url) {
    return fetchWithTimeout(url, function (r) { return r.json(); });
  }
  function tencentBars(url, period) {
    return fetchJson(url).then(function (d) {
      var data = d && d.data && typeof d.data === "object" ? d.data[Object.keys(d.data)[0]] : null;
      if (!data) throw new Error("无 K 线数据");
      var arr = data["qfq" + period] || data[period] || data.qfqday || data.day;
      var bars = normalizeBars((arr || []).map(function (b) { return [b[0], b[1], b[3], b[4], b[2], b[5]]; }));
      if (bars.length < 2) throw new Error("无 K 线数据");
      return bars;
    });
  }
  function usSuffixFromQuote(sym) {
    return fetchWithTimeout("https://qt.gtimg.cn/q=us" + sym, function (r) { return r.arrayBuffer(); }).then(function (b) {
      var t = new TextDecoder("gbk").decode(b);
      var m = /="([^"]*)"/.exec(t);
      if (!m) return null;
      var f = m[1].split("~");
      return f[2] && /\./.test(f[2]) ? f[2] : null;
    }).catch(function () { return null; });
  }

  // src: { market: "US"|"HK"|"CN"|"KR", symbol, ex, suffix, local: {daily: [[d,o,h,l,c,v]...], weekly:[{d,c}]} }
  function gtKey(src) {
    if (src.market === "HK") {
      var c = String(src.symbol).replace(/\.HK$/i, "").trim();
      if (/^\d+$/.test(c)) {
        while (c.length < 5) c = "0" + c;
        return "hk" + c;
      }
      return "hk" + c.toUpperCase();
    }
    if (src.market === "CN" || /\.(SS|SZ|BJ)$/i.test(String(src.symbol || ""))) {
      var s = String(src.symbol || "").toUpperCase();
      if (/\.SS$/.test(s)) return "sh" + s.replace(/\.SS$/, "");
      if (/\.SZ$/.test(s)) return "sz" + s.replace(/\.SZ$/, "");
      if (/\.BJ$/.test(s)) return "bj" + s.replace(/\.BJ$/, "");
      var code6 = s.replace(/\D/g, "");
      var pfx = src.ex === "SSE" || /^6/.test(code6) ? "sh" : (src.ex === "BSE" || /^[489]/.test(code6) ? "bj" : "sz");
      return pfx + code6;
    }
    return String(src.symbol).toUpperCase();
  }

  function remote(src, period) {
    var n = period === "day" ? 320 : period === "month" ? 120 : 170;
    if (src.market === "HK") {
      var key = gtKey(src);
      return tencentBars("https://web.ifzq.gtimg.cn/appstock/app/hkfqkline/get?param=" + key + "," + period + ",,," + n + ",qfq", period);
    }
    if (src.market === "CN" || /\.(SS|SZ|BJ)$/i.test(String(src.symbol || ""))) {
      var cnKey = gtKey(src);
      return tencentBars("https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get?param=" + cnKey + "," + period + ",,," + n + ",qfq", period)
        .catch(function () {
          return tencentBars("https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=" + cnKey + "," + period + ",,," + n + ",qfq", period);
        });
    }
    var sym = String(src.symbol).toUpperCase();
    function withSuffix(suf) {
      return tencentBars("https://web.ifzq.gtimg.cn/appstock/app/usfqkline/get?param=us" + suf + "," + period + ",,," + n + ",qfq", period);
    }
    if (src.usDirectSuffix) return withSuffix(src.usDirectSuffix);
    var guess = sym.replace(/-/g, ".") + (src.ex === "NYSE" ? ".N" : src.ex === "AMEX" ? ".AM" : ".OQ");
    return usSuffixFromQuote(sym).then(function (suf) {
      return withSuffix(suf || guess).catch(function (e) {
        if (suf && suf !== guess) return withSuffix(guess);
        throw e;
      });
    });
  }

  function localBars(src, period) {
    var loc = src.local || {};
    var daily = normalizeBars(loc.daily || []);
    if (daily.length >= 2) {
      if (period === "week") return weeklyFromDaily(daily);
      if (period === "month") return monthlyFromDaily(daily);
      return daily;
    }
    if ((period === "week" || period === "month") && loc.weekly && loc.weekly.length >= 2) {
      var w = loc.weekly, out = [];
      for (var i = 0; i < w.length; i++) {
        var c = +w[i].c, o = i > 0 ? +w[i - 1].c : c;
        out.push({ d: w[i].d, o: o, h: Math.max(o, c), l: Math.min(o, c), c: c, v: 0, closeOnly: true });
      }
      return period === "month" ? monthlyFromDaily(out) : out;
    }
    return [];
  }

  function load(src, period) {
    var ck = src.market + ":" + gtKey(src) + "|" + period;
    var hit = cache[ck];
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.promise;
    var p;
    if (period === "month" && src.market !== "KR") {
      // 美股/港股月K：直接拉取腾讯真实月K（最多 120 个月），保证 MA20/MA60/BOLL(20)/RSI(24) 有足够历史
      p = remote(src, "month").then(function (bars) {
        return { bars: bars, source: "tencent" };
      }).catch(function () {
        // 接口不可用时回退：用真实日K按 YYYY-MM 聚合
        return load(src, "day").then(function (r) {
          var mb = monthlyFromDaily(r.bars);
          if (mb.length < 2) throw new Error("月K数据不足");
          return { bars: mb, source: r.source };
        });
      });
    } else if (period === "month") {
      // 韩股（腾讯无韩国市场接口）：基于本地真实日K/周K按月聚合；历史不足的指标显示 —
      p = load(src, "day").then(function (r) {
        var mb = monthlyFromDaily(r.bars);
        if (mb.length < 2) throw new Error("月K数据不足");
        return { bars: mb, source: r.source };
      });
    } else if (src.market === "KR") {
      var lb = localBars(src, period);
      p = lb.length >= 2 ? Promise.resolve({ bars: lb, source: "local" }) : Promise.reject(new Error("暂无本地 K 线数据"));
    } else {
      p = remote(src, period).then(function (bars) { return { bars: bars, source: "tencent" }; }).catch(function (e) {
        var l = localBars(src, period);
        if (l.length >= 2) return { bars: l, source: "local" };
        if (period === "week") {
          return load(src, "day").then(function (r) { return { bars: weeklyFromDaily(r.bars), source: r.source }; });
        }
        throw e;
      });
    }
    var entry = { promise: p, at: Date.now() };
    cache[ck] = entry;
    p.catch(function () { if (cache[ck] === entry) delete cache[ck]; });
    return p;
  }

  // ------------------------------------------------------------ cost basis & earnings markers
  function ymdToDayNum(ymd) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || "").trim());
    if (!m) return NaN;
    return Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86400000);
  }

  function weekKeyOf(ymd) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || "").trim());
    if (!m) return "";
    var dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    var day = (dt.getUTCDay() + 6) % 7;
    return new Date(dt.getTime() - day * 86400000).toISOString().slice(0, 10);
  }

  function resolveCostBasis(src, cur) {
    var c = src && src.costBasis;
    if (c && isNum(Number(c.avgCost)) && Number(c.avgCost) > 0) {
      var cc = c.currency ? String(c.currency).toUpperCase() : cur;
      if (!cur || !cc || cc === cur) {
        return { avgCost: Number(c.avgCost), shares: isNum(Number(c.shares)) ? Number(c.shares) : 0, currency: cc || cur };
      }
      return null;
    }
    if (window.StockPortfolio && typeof window.StockPortfolio.get === "function" && src && src.symbol) {
      var h = window.StockPortfolio.get(src.symbol);
      if (h && isNum(h.avgCost) && h.avgCost > 0 && isNum(h.shares) && h.shares > 0) {
        var hc = h.currency ? String(h.currency).toUpperCase() : cur;
        if (!cur || !hc || hc === cur) {
          return { avgCost: h.avgCost, shares: h.shares, currency: hc || cur };
        }
      }
    }
    return null;
  }

  function resolvePlanLevels(src, cur) {
    var p = src && src.planLevels;
    if (p && typeof p === "object") {
      var pc = p.currency ? String(p.currency).toUpperCase() : cur;
      if (cur && pc && pc !== cur) return null;
      var tp = isNum(Number(p.targetPrice)) && Number(p.targetPrice) > 0 ? Number(p.targetPrice) : null;
      var sp = isNum(Number(p.stopPrice)) && Number(p.stopPrice) > 0 ? Number(p.stopPrice) : null;
      if (tp !== null || sp !== null) return { targetPrice: tp, stopPrice: sp, currency: pc || cur };
      return null;
    }
    if (window.StockNotes && typeof window.StockNotes.get === "function" && src && src.symbol) {
      var n = window.StockNotes.get(src.symbol);
      if (n) {
        var nc = n.currency ? String(n.currency).toUpperCase() : cur;
        if (!cur || !nc || nc === cur) {
          var ntp = isNum(n.targetPrice) && n.targetPrice > 0 ? n.targetPrice : null;
          var nsp = isNum(n.stopPrice) && n.stopPrice > 0 ? n.stopPrice : null;
          if (ntp !== null || nsp !== null) return { targetPrice: ntp, stopPrice: nsp, currency: nc || cur };
        }
      }
    }
    return null;
  }

  function normalizeEvents(rawEvents) {
    if (!Array.isArray(rawEvents) || !rawEvents.length) return [];
    var byDate = {};
    rawEvents.forEach(function (ev) {
      if (!ev || typeof ev !== "object") return;
      var d = String(ev.date || "").trim().slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return;
      var item = {
        date: d,
        label: String(ev.label || "").trim(),
        form: String(ev.form || "").trim(),
        title: String(ev.title || "").trim()
      };
      var prev = byDate[d];
      if (!prev || (item.label && !prev.label) || (item.title && !prev.title)) {
        byDate[d] = item;
      }
    });
    return Object.keys(byDate).sort().map(function (k) { return byDate[k]; });
  }

  function mapEventsToBars(events, bars, period) {
    var map = {};
    if (!events || !events.length || !bars || !bars.length) return map;
    if (period === "month") {
      var byYm = {};
      bars.forEach(function (b, i) { byYm[String(b.d || "").slice(0, 7)] = i; });
      events.forEach(function (ev) {
        var idx = byYm[ev.date.slice(0, 7)];
        if (idx !== undefined) {
          if (!map[idx]) map[idx] = [];
          map[idx].push(ev);
        }
      });
      return map;
    }
    if (period === "week") {
      var byWk = {};
      bars.forEach(function (b, i) {
        var wk = weekKeyOf(b.d);
        if (wk) byWk[wk] = i;
      });
      events.forEach(function (ev) {
        var idx = byWk[weekKeyOf(ev.date)];
        if (idx !== undefined) {
          if (!map[idx]) map[idx] = [];
          map[idx].push(ev);
        }
      });
      return map;
    }
    // 日K：精确匹配或向后顺延最多 4 个自然日吸附至紧随其后的交易日
    var firstDay = ymdToDayNum(bars[0].d);
    var lastDay = ymdToDayNum(bars[bars.length - 1].d);
    var barDays = bars.map(function (b) { return ymdToDayNum(b.d); });
    events.forEach(function (ev) {
      var ed = ymdToDayNum(ev.date);
      if (!isFinite(ed) || ed < firstDay - 3 || ed > lastDay) return;
      var best = -1;
      for (var i = 0; i < barDays.length; i++) {
        var diff = barDays[i] - ed;
        if (diff >= 0 && diff <= 4) { best = i; break; }
      }
      if (best >= 0) {
        if (!map[best]) map[best] = [];
        map[best].push(ev);
      }
    });
    return map;
  }

  function resolveTrades(src, cur) {
    var rawList = null;
    if (src && Array.isArray(src.trades)) {
      var sc = src.tradesCurrency ? String(src.tradesCurrency).toUpperCase() : cur;
      if (!cur || !sc || sc === cur) rawList = src.trades;
    } else if (window.StockPortfolio && typeof window.StockPortfolio.get === "function" && src && src.symbol) {
      var h = window.StockPortfolio.get(src.symbol);
      if (h && Array.isArray(h.trades) && h.trades.length) {
        var hc = h.currency ? String(h.currency).toUpperCase() : cur;
        if (!cur || !hc || hc === cur) rawList = h.trades;
      }
    }
    if (!rawList || !rawList.length) return [];
    var out = [];
    rawList.forEach(function (tr) {
      if (!tr || typeof tr !== "object") return;
      var side = tr.side === "sell" ? "sell" : tr.side === "buy" ? "buy" : "";
      var d = String(tr.date || "").trim().slice(0, 10);
      var shares = Number(tr.shares);
      var price = Number(tr.price);
      if (!side || !/^\d{4}-\d{2}-\d{2}$/.test(d) || !isNum(shares) || shares <= 0 || !isNum(price) || price <= 0) return;
      var fee = Number(tr.fee || 0);
      out.push({
        date: d,
        side: side,
        shares: shares,
        price: price,
        fee: isNum(fee) && fee >= 0 ? fee : 0,
        note: typeof tr.note === "string" ? tr.note.trim() : ""
      });
    });
    out.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
    return out;
  }

  function mapTradesToBars(trades, bars, period) {
    var map = {};
    if (!trades || !trades.length || !bars || !bars.length) return map;
    function pushAt(idx, tr) {
      if (!map[idx]) map[idx] = { buys: [], sells: [], all: [] };
      if (tr.side === "buy") map[idx].buys.push(tr);
      else map[idx].sells.push(tr);
      map[idx].all.push(tr);
    }
    if (period === "month") {
      var byYm = {};
      bars.forEach(function (b, i) { byYm[String(b.d || "").slice(0, 7)] = i; });
      trades.forEach(function (tr) {
        var idx = byYm[tr.date.slice(0, 7)];
        if (idx !== undefined) pushAt(idx, tr);
      });
      return map;
    }
    if (period === "week") {
      var byWk = {};
      bars.forEach(function (b, i) {
        var wk = weekKeyOf(b.d);
        if (wk) byWk[wk] = i;
      });
      trades.forEach(function (tr) {
        var idx = byWk[weekKeyOf(tr.date)];
        if (idx !== undefined) pushAt(idx, tr);
      });
      return map;
    }
    // 日K：精确匹配或向后顺延最多 4 个自然日吸附至紧随其后的交易日
    var firstDay = ymdToDayNum(bars[0].d);
    var lastDay = ymdToDayNum(bars[bars.length - 1].d);
    var barDays = bars.map(function (b) { return ymdToDayNum(b.d); });
    trades.forEach(function (tr) {
      var td = ymdToDayNum(tr.date);
      if (!isFinite(td) || td < firstDay - 3 || td > lastDay) return;
      var best = -1;
      for (var i = 0; i < barDays.length; i++) {
        var diff = barDays[i] - td;
        if (diff >= 0 && diff <= 4) { best = i; break; }
      }
      if (best >= 0) pushAt(best, tr);
    });
    return map;
  }

  function benchmarkFor(src) {
    var mk = String((src && src.market) || "US").toUpperCase();
    if (mk === "HK") return { id: "HSI", label: "恒生指数", market: "HK", symbol: "HSI", ex: "HKEX" };
    if (mk === "CN") return { id: "CSI300", label: "沪深300", market: "CN", symbol: "000300.SS", ex: "SSE" };
    return { id: "SPY", label: "标普500", market: "US", symbol: "SPY", ex: "AMEX", usDirectSuffix: "SPY.AM" };
  }

  function computeRelativeSeries(viewBars, benchBars, period) {
    if (!viewBars || viewBars.length < 2 || !benchBars || benchBars.length < 2) return null;
    var aligned = new Array(viewBars.length);
    if (period === "month") {
      var byYm = {};
      benchBars.forEach(function (b) { byYm[String(b.d || "").slice(0, 7)] = b.c; });
      for (var i = 0; i < viewBars.length; i++) {
        var ym = String(viewBars[i].d || "").slice(0, 7);
        aligned[i] = isNum(byYm[ym]) ? byYm[ym] : null;
      }
    } else if (period === "week") {
      var byWk = {};
      benchBars.forEach(function (b) {
        var wk = weekKeyOf(b.d);
        if (wk) byWk[wk] = b.c;
      });
      for (var j = 0; j < viewBars.length; j++) {
        var w = weekKeyOf(viewBars[j].d);
        aligned[j] = isNum(byWk[w]) ? byWk[w] : null;
      }
    } else {
      // 日K：精确匹配，节假日错位时向前回溯最多 7 个自然日
      var bDays = benchBars.map(function (b) { return { day: ymdToDayNum(b.d), c: b.c }; });
      var ptr = 0;
      for (var k = 0; k < viewBars.length; k++) {
        var vd = ymdToDayNum(viewBars[k].d);
        if (!isFinite(vd)) { aligned[k] = null; continue; }
        while (ptr + 1 < bDays.length && bDays[ptr + 1].day <= vd) ptr++;
        var cand = bDays[ptr];
        if (cand && cand.day <= vd && vd - cand.day <= 7 && isNum(cand.c) && cand.c > 0) aligned[k] = cand.c;
        else aligned[k] = null;
      }
    }
    var baseIdx = -1;
    for (var m = 0; m < viewBars.length; m++) {
      if (isNum(viewBars[m].c) && viewBars[m].c > 0 && isNum(aligned[m]) && aligned[m] > 0) { baseIdx = m; break; }
    }
    if (baseIdx < 0) return null;
    var baseS = viewBars[baseIdx].c, baseB = aligned[baseIdx];
    var stockPct = new Array(viewBars.length);
    var benchPct = new Array(viewBars.length);
    var alphaPct = new Array(viewBars.length);
    var validCnt = 0;
    for (var p = 0; p < viewBars.length; p++) {
      if (p < baseIdx || !isNum(viewBars[p].c) || !isNum(aligned[p])) {
        stockPct[p] = null; benchPct[p] = null; alphaPct[p] = null;
      } else {
        stockPct[p] = (viewBars[p].c / baseS - 1) * 100;
        benchPct[p] = (aligned[p] / baseB - 1) * 100;
        alphaPct[p] = stockPct[p] - benchPct[p];
        validCnt++;
      }
    }
    if (validCnt < 2) return null;
    return { baseIdx: baseIdx, stockPct: stockPct, benchPct: benchPct, alphaPct: alphaPct };
  }

  function fmtSharesCompact(v) {
    if (!isNum(v)) return "—";
    if (Math.abs(v - Math.round(v)) < 1e-6) return Math.round(v).toLocaleString("en-US");
    return Number(v.toFixed(4)).toLocaleString("en-US", { maximumFractionDigits: 4 });
  }

  // ------------------------------------------------------------ component
  function segHtml(kind, value, opts) {
    return '<div class="seg kx-seg" role="group">' + opts.map(function (o) {
      return '<button type="button" data-kx-' + kind + '="' + o[0] + '" aria-pressed="' + (o[0] === value) + '">' + o[1] + "</button>";
    }).join("") + "</div>";
  }

  function mount(host, src) {
    if (!host) return;
    var cur = src.currency || "USD";
    var benchMeta = benchmarkFor(src);
    var st = {
      all: [], view: [], ind: null, offset: 0, source: "", active: -1, pinned: false, seq: 0, geom: null,
      costBasis: resolveCostBasis(src, cur),
      planLevels: resolvePlanLevels(src, cur),
      trades: resolveTrades(src, cur),
      tradeMap: {},
      events: normalizeEvents(src.events),
      eventMap: {},
      benchMeta: benchMeta,
      benchState: "idle", // idle | loading | ready | error
      benchBars: null,
      benchPeriod: "",
      benchSeq: 0,
      rs: null
    };
    host.classList.add("kx");
    host.innerHTML =
      '<div class="kx-readout" id="kx-readout"><div class="kx-loading muted small">正在加载 K 线…</div></div>' +
      '<div class="kx-tools">' +
        segHtml("period", pref.period, [["day", "日K"], ["week", "周K"], ["month", "月K"]]) +
        segHtml("range", pref.range, [["1M", "1月"], ["3M", "3月"], ["6M", "6月"], ["1Y", "1年"]]) +
        '<div class="kx-ind-groups">' +
          segHtml("overlay", indPref.overlay, [["MA", "MA"], ["BOLL", "BOLL"], ["NONE", "无"]]) +
          segHtml("sub", indPref.sub, [["VOL", "成交量"], ["MACD", "MACD"], ["RSI", "RSI"], ["RS", "强弱"]]) +
          '<div class="kx-aux-toggles" id="kx-aux-toggles"></div>' +
        "</div>" +
      "</div>" +
      '<div class="kx-ind-strip" id="kx-ind-strip"></div>' +
      '<div class="kx-plot" id="kx-plot"><div class="kx-placeholder muted small">正在加载 K 线…</div></div>' +
      '<div class="kx-foot muted" id="kx-foot"></div>';

    var readout = host.querySelector("#kx-readout");
    var indStrip = host.querySelector("#kx-ind-strip");
    var plot = host.querySelector("#kx-plot");
    var foot = host.querySelector("#kx-foot");
    var auxToggles = host.querySelector("#kx-aux-toggles");

    function renderAuxToggles() {
      if (!auxToggles) return;
      var html = "";
      if (st.costBasis) {
        html += '<button type="button" class="kx-tog-btn' + (indPref.showCost ? " is-on" : "") + '" data-kx-toggle-cost="1" aria-pressed="' + (!!indPref.showCost) + '">成本线</button>';
      }
      if (st.planLevels) {
        html += '<button type="button" class="kx-tog-btn' + (indPref.showPlan ? " is-on" : "") + '" data-kx-toggle-plan="1" aria-pressed="' + (!!indPref.showPlan) + '">目标/止损</button>';
      }
      if (st.trades.length) {
        html += '<button type="button" class="kx-tog-btn' + (indPref.showTrades ? " is-on" : "") + '" data-kx-toggle-trades="1" aria-pressed="' + (!!indPref.showTrades) + '">买卖点</button>';
      }
      if (st.events.length) {
        html += '<button type="button" class="kx-tog-btn' + (indPref.showEvents ? " is-on" : "") + '" data-kx-toggle-events="1" aria-pressed="' + (!!indPref.showEvents) + '">财报日</button>';
      }
      auxToggles.innerHTML = html;
      auxToggles.style.display = html ? "" : "none";
    }
    renderAuxToggles();

    function ensureBench() {
      if (indPref.sub !== "RS") return;
      if (st.benchPeriod === pref.period && (st.benchState === "ready" || st.benchState === "loading")) return;
      var bseq = ++st.benchSeq;
      st.benchPeriod = pref.period;
      st.benchState = "loading";
      st.benchBars = null;
      st.rs = null;
      load(st.benchMeta, pref.period).then(function (r) {
        if (bseq !== st.benchSeq || !host.isConnected) return;
        st.benchBars = r.bars;
        st.benchState = "ready";
        if (st.view.length >= 2 && indPref.sub === "RS") {
          draw();
          showReadout(st.pinned && st.active >= 0 ? st.active : -1, st.pinned && st.active >= 0);
        }
      }).catch(function () {
        if (bseq !== st.benchSeq || !host.isConnected) return;
        st.benchBars = null;
        st.benchState = "error";
        st.rs = null;
        if (st.view.length >= 2 && indPref.sub === "RS") {
          draw();
          showReadout(st.pinned && st.active >= 0 ? st.active : -1, st.pinned && st.active >= 0);
        }
      });
    }

    host.querySelector(".kx-tools").addEventListener("click", function (e) {
      var b = e.target.closest("button");
      if (!b) return;
      var needReload = false;
      if (b.hasAttribute("data-kx-period")) {
        pref.period = b.getAttribute("data-kx-period");
        savePref();
        needReload = true;
      } else if (b.hasAttribute("data-kx-range")) {
        pref.range = b.getAttribute("data-kx-range");
        savePref();
        needReload = true;
      } else if (b.hasAttribute("data-kx-overlay")) {
        indPref.overlay = b.getAttribute("data-kx-overlay");
        saveIndPref();
      } else if (b.hasAttribute("data-kx-sub")) {
        indPref.sub = b.getAttribute("data-kx-sub");
        saveIndPref();
        if (indPref.sub === "RS") ensureBench();
        updateFoot();
      } else if (b.hasAttribute("data-kx-toggle-cost")) {
        indPref.showCost = !indPref.showCost;
        saveIndPref();
        renderAuxToggles();
      } else if (b.hasAttribute("data-kx-toggle-plan")) {
        indPref.showPlan = !indPref.showPlan;
        saveIndPref();
        renderAuxToggles();
      } else if (b.hasAttribute("data-kx-toggle-trades")) {
        indPref.showTrades = !indPref.showTrades;
        saveIndPref();
        renderAuxToggles();
      } else if (b.hasAttribute("data-kx-toggle-events")) {
        indPref.showEvents = !indPref.showEvents;
        saveIndPref();
        renderAuxToggles();
      } else {
        return;
      }
      host.querySelectorAll("[data-kx-period]").forEach(function (x) { x.setAttribute("aria-pressed", String(x.getAttribute("data-kx-period") === pref.period)); });
      host.querySelectorAll("[data-kx-range]").forEach(function (x) { x.setAttribute("aria-pressed", String(x.getAttribute("data-kx-range") === pref.range)); });
      host.querySelectorAll("[data-kx-overlay]").forEach(function (x) { x.setAttribute("aria-pressed", String(x.getAttribute("data-kx-overlay") === indPref.overlay)); });
      host.querySelectorAll("[data-kx-sub]").forEach(function (x) { x.setAttribute("aria-pressed", String(x.getAttribute("data-kx-sub") === indPref.sub)); });
      if (needReload) {
        st.active = -1; st.pinned = false;
        reload();
      } else if (st.view.length >= 2) {
        draw();
        showReadout(st.pinned && st.active >= 0 ? st.active : -1, st.pinned && st.active >= 0);
      }
    });

    function updateFoot() {
      if (!st.source) return;
      foot.textContent = (st.source === "tencent" ? "K 线数据：腾讯证券公开行情（前复权）" : "K 线数据：每日更新的本地数据（Yahoo Finance）") +
        (st.events.length ? "；财报日节点来自 SEC EDGAR / 财报档案" : "") +
        (indPref.sub === "RS" ? "；相对强弱基准：" + st.benchMeta.label + "（腾讯前复权）" : "") +
        "。左右拖动或按住图表可逐根查看；上下滑动仍可滚动页面。技术指标均由真实 OHLCV 实时计算，仅供参考。";
    }

    function count() {
      if (pref.period === "month") {
        if (pref.range === "1M") return 6;
        if (pref.range === "3M") return 12;
        if (pref.range === "6M") return 18;
        return 24;
      }
      var wk = pref.period === "week";
      if (pref.range === "1M") return wk ? 12 : 22;
      if (pref.range === "3M") return wk ? 14 : 64;
      if (pref.range === "6M") return wk ? 27 : 128;
      return wk ? 53 : 252;
    }

    function reload() {
      var seq = ++st.seq;
      if (!st.all.length) plot.innerHTML = '<div class="kx-placeholder muted small">正在加载 K 线…</div>';
      if (indPref.sub === "RS") ensureBench();
      load(src, pref.period).then(function (r) {
        if (seq !== st.seq || !host.isConnected) return;
        st.all = r.bars; st.source = r.source;
        st.ind = computeIndicators(st.all);
        st.view = st.all.slice(Math.max(0, st.all.length - count()));
        st.offset = st.all.length - st.view.length;
        updateFoot();
        draw();
        showReadout(st.pinned && st.active >= 0 ? st.active : -1, false);
      }).catch(function (e) {
        if (seq !== st.seq || !host.isConnected) return;
        st.all = []; st.view = []; st.ind = null; st.active = -1; st.pinned = false; st.readoutActive = false;
        foot.textContent = "";
        readout.innerHTML = '<div class="muted small">K 线数据暂不可用</div>';
        indStrip.innerHTML = "";
        var safeTv = /^https?:\/\//i.test(String(src.tvUrl || "")) ? src.tvUrl : "";
        plot.innerHTML = '<div class="tv-fallback">K 线数据加载失败（' + esc(e.message) + "）。请检查网络后刷新页面" + (safeTv ? '，或 <a href="' + esc(safeTv) + '" target="_blank" rel="noopener noreferrer">在 TradingView 网站查看</a>' : "") + "。</div>";
      });
    }

    function niceStep(span, n) {
      if (!(span > 0)) return 1;
      var raw = span / n, mag = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / mag;
      return (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * mag;
    }

    function updateIndReadouts(gi, bar) {
      var ind = st.ind;
      if (!ind || gi < 0 || gi >= st.all.length) {
        indStrip.innerHTML = "";
        return;
      }
      // Main overlay readout (non-occluded HTML strip above plot)
      var stripHtml = "";
      if (indPref.overlay === "MA") {
        stripHtml =
          '<span class="kx-iv"><i class="kx-dot-c" style="background:var(--c2)"></i>MA5 <b>' + esc(fmtIndPrice(ind.ma5[gi], cur)) + "</b></span>" +
          '<span class="kx-iv"><i class="kx-dot-c" style="background:var(--c1)"></i>MA20 <b>' + esc(fmtIndPrice(ind.ma20[gi], cur)) + "</b></span>" +
          '<span class="kx-iv"><i class="kx-dot-c" style="background:var(--c4)"></i>MA60 <b>' + esc(fmtIndPrice(ind.ma60[gi], cur)) + "</b></span>";
      } else if (indPref.overlay === "BOLL") {
        stripHtml =
          '<span class="kx-iv kx-iv-label">BOLL(20,2)</span>' +
          '<span class="kx-iv"><i class="kx-dot-c" style="background:var(--c2)"></i>上 <b>' + esc(fmtIndPrice(ind.bollUp[gi], cur)) + "</b></span>" +
          '<span class="kx-iv"><i class="kx-dot-c" style="background:var(--c1)"></i>中 <b>' + esc(fmtIndPrice(ind.bollMid[gi], cur)) + "</b></span>" +
          '<span class="kx-iv"><i class="kx-dot-c" style="background:var(--c4)"></i>下 <b>' + esc(fmtIndPrice(ind.bollDn[gi], cur)) + "</b></span>";
      } else {
        stripHtml = '<span class="kx-iv muted">主图指标：无（裸K）</span>';
      }
      if (st.costBasis && indPref.showCost) {
        var ac = st.costBasis.avgCost;
        var diffPct = bar && isNum(bar.c) && ac > 0 ? ((bar.c / ac - 1) * 100) : null;
        var outNote = st.costOutOfRange === "above" ? "（高于视图）" : st.costOutOfRange === "below" ? "（低于视图）" : "";
        stripHtml += '<span class="kx-iv kx-iv-cost"><i class="kx-dot-c kx-dot-dash"></i>持仓成本 <b>' + esc(fmtP(ac, cur)) + "</b>" +
          (isNum(diffPct) ? ' <em class="' + cls(diffPct) + '">(' + esc(fmtPct(diffPct)) + ")</em>" : "") +
          (outNote ? '<span class="muted">' + outNote + "</span>" : "") +
          "</span>";
      }
      if (st.planLevels && indPref.showPlan) {
        if (isNum(st.planLevels.targetPrice)) {
          var tp = st.planLevels.targetPrice;
          var tDiff = bar && isNum(bar.c) && bar.c > 0 ? ((tp / bar.c - 1) * 100) : null;
          var tOut = st.targetOutOfRange === "above" ? "（高于视图）" : st.targetOutOfRange === "below" ? "（低于视图）" : "";
          stripHtml += '<span class="kx-iv kx-iv-plan"><i class="kx-dot-c kx-dot-dash-up"></i>目标 <b>' + esc(fmtP(tp, cur)) + "</b>" +
            (isNum(tDiff) ? ' <em class="' + cls(tDiff) + '">(' + esc(fmtPct(tDiff)) + ")</em>" : "") +
            (tOut ? '<span class="muted">' + tOut + "</span>" : "") +
            "</span>";
        }
        if (isNum(st.planLevels.stopPrice)) {
          var sp = st.planLevels.stopPrice;
          var sDiff = bar && isNum(bar.c) && bar.c > 0 ? ((sp / bar.c - 1) * 100) : null;
          var sOut = st.stopOutOfRange === "above" ? "（高于视图）" : st.stopOutOfRange === "below" ? "（低于视图）" : "";
          stripHtml += '<span class="kx-iv kx-iv-plan"><i class="kx-dot-c kx-dot-dash-down"></i>止损 <b>' + esc(fmtP(sp, cur)) + "</b>" +
            (isNum(sDiff) ? ' <em class="' + cls(sDiff) + '">(' + esc(fmtPct(sDiff)) + ")</em>" : "") +
            (sOut ? '<span class="muted">' + sOut + "</span>" : "") +
            "</span>";
        }
      }
      indStrip.innerHTML = stripHtml;

      // Sub-pane readout inside SVG separator strip
      var svg = plot.querySelector("svg");
      var subEl = svg ? svg.querySelector(".kx-sub-readout") : null;
      if (!subEl) return;
      if (indPref.sub === "VOL") {
        subEl.textContent = "成交量  " + (bar && bar.v > 0 ? fmtVol(bar.v) : "—");
      } else if (indPref.sub === "MACD") {
        subEl.textContent = "MACD(12,26,9)  DIF " + fmtMacd(ind.dif[gi], cur) +
          "  DEA " + fmtMacd(ind.dea[gi], cur) +
          "  BAR " + fmtMacdSigned(ind.macdBar[gi], cur);
      } else if (indPref.sub === "RSI") {
        subEl.textContent = "RSI6 " + fmtRsi(ind.rsi6[gi]) +
          "  RSI12 " + fmtRsi(ind.rsi12[gi]) +
          "  RSI24 " + fmtRsi(ind.rsi24[gi]);
      } else if (indPref.sub === "RS") {
        var bLbl = st.benchMeta ? st.benchMeta.label : "基准";
        var vi = gi - st.offset;
        if (st.rs && vi >= 0 && vi < st.rs.stockPct.length && isNum(st.rs.stockPct[vi]) && isNum(st.rs.benchPct[vi])) {
          subEl.textContent = "强弱(vs " + bLbl + ")  个股 " + fmtPct(st.rs.stockPct[vi]) +
            "  基准 " + fmtPct(st.rs.benchPct[vi]) +
            "  超额 " + fmtPct(st.rs.alphaPct[vi]);
        } else if (st.benchState === "loading") {
          subEl.textContent = "强弱(vs " + bLbl + ")  正在加载基准曲线…";
        } else if (st.benchState === "error") {
          subEl.textContent = "强弱(vs " + bLbl + ")  基准行情暂不可用";
        } else {
          subEl.textContent = "强弱(vs " + bLbl + ")  区间重叠数据不足";
        }
      }
    }

    function draw() {
      var bars = st.view;
      var ind = st.ind;
      if (bars.length < 2 || !ind) { plot.innerHTML = '<p class="muted">暂无 K 线数据</p>'; return; }
      st.eventMap = (st.events.length && indPref.showEvents) ? mapEventsToBars(st.events, bars, pref.period) : {};
      st.tradeMap = (st.trades.length && indPref.showTrades) ? mapTradesToBars(st.trades, bars, pref.period) : {};
      st.rs = (indPref.sub === "RS" && st.benchState === "ready" && st.benchBars) ? computeRelativeSeries(bars, st.benchBars, pref.period) : null;
      var hasVisibleEvents = Object.keys(st.eventMap).length > 0;
      var hasVisibleTrades = Object.keys(st.tradeMap).length > 0;
      var W = Math.max(240, Math.floor(plot.clientWidth || host.clientWidth || 320));
      var H = W < 520 ? 375 : 445;
      var axisW = W < 400 ? 58 : 64;
      var Lp = 4, Rp = W - axisW;
      var pw = Rp - Lp;
      var dateH = 22;
      var priceRatio = indPref.sub === "VOL" ? 0.72 : 0.66;
      var priceTop = 0, priceH = Math.round((H - dateH) * priceRatio);
      var stripTop = priceTop + priceH, stripH = 20;
      var volTop = stripTop + stripH, volBot = H - dateH;
      var volH = volBot - volTop;
      var padT = hasVisibleTrades ? Math.max(priceH * 0.12, 22) : priceH * 0.11;
      var padB = (hasVisibleEvents && hasVisibleTrades) ? Math.max(priceH * 0.12, 34) : (hasVisibleEvents || hasVisibleTrades) ? Math.max(priceH * 0.09, 24) : priceH * 0.09;

      var lo = Infinity, hi = -Infinity;
      bars.forEach(function (b, i) {
        var gi = st.offset + i;
        lo = Math.min(lo, b.l); hi = Math.max(hi, b.h);
        if (indPref.overlay === "MA") {
          [ind.ma5[gi], ind.ma20[gi], ind.ma60[gi]].forEach(function (m) {
            if (isNum(m)) { lo = Math.min(lo, m); hi = Math.max(hi, m); }
          });
        } else if (indPref.overlay === "BOLL") {
          [ind.bollUp[gi], ind.bollMid[gi], ind.bollDn[gi]].forEach(function (m) {
            if (isNum(m)) { lo = Math.min(lo, m); hi = Math.max(hi, m); }
          });
        }
      });
      // 若持仓成本/目标价/止损价落在视图价格区间合理范围内（避免极端参考价压扁 K 线），纳入纵轴范围
      var rawLo = lo, rawHi = hi;
      var showCostLine = !!(st.costBasis && indPref.showCost && isNum(st.costBasis.avgCost) && st.costBasis.avgCost > 0);
      var showPlanLines = !!(st.planLevels && indPref.showPlan);
      st.costOutOfRange = "";
      st.targetOutOfRange = "";
      st.stopOutOfRange = "";
      function maybeExpandRange(val) {
        if (isNum(val) && val > 0 && isFinite(rawLo) && isFinite(rawHi) && rawHi > 0) {
          if (val >= rawLo * 0.65 && val <= rawHi * 1.35) {
            lo = Math.min(lo, val);
            hi = Math.max(hi, val);
          }
        }
      }
      if (showCostLine) maybeExpandRange(st.costBasis.avgCost);
      if (showPlanLines) {
        if (isNum(st.planLevels.targetPrice)) maybeExpandRange(st.planLevels.targetPrice);
        if (isNum(st.planLevels.stopPrice)) maybeExpandRange(st.planLevels.stopPrice);
      }
      if (!(hi > lo)) { hi = lo * 1.02 + 0.01; lo = lo * 0.98; }
      var span = hi - lo;
      var innerH = priceH - padT - padB;
      var yLo = lo - span * padB / innerH, yHi = hi + span * padT / innerH;
      function y(v) { return priceTop + (1 - (v - yLo) / (yHi - yLo)) * priceH; }
      var step = pw / bars.length;
      var bw = Math.max(1, Math.min(14, step * 0.66));
      function x(i) { return Lp + step * (i + 0.5); }

      var grid = cssVar("--border"), txt = cssVar("--text-3"), txt2 = cssVar("--text-2");
      var up = cssVar("--up"), down = cssVar("--down"), accent = cssVar("--accent");
      var onAccent = cssVar("--on-accent") || "#fff";
      var c1 = cssVar("--c1"), c2 = cssVar("--c2"), c4 = cssVar("--c4"), c5 = cssVar("--c5") || "#db2777";
      var surf = cssVar("--surface");
      var costCol = cssVar("--c2") || "#d97706";

      function linePath(arr, yFn) {
        var d = "", started = false;
        for (var i = 0; i < bars.length; i++) {
          var v = arr[st.offset + i];
          if (!isNum(v)) { started = false; continue; }
          d += (started ? "L" : "M") + x(i).toFixed(1) + " " + yFn(v).toFixed(1);
          started = true;
        }
        return d;
      }
      function viewLinePath(arr, yFn) {
        var d = "", started = false;
        for (var i = 0; i < bars.length; i++) {
          var v = arr[i];
          if (!isNum(v)) { started = false; continue; }
          d += (started ? "L" : "M") + x(i).toFixed(1) + " " + yFn(v).toFixed(1);
          started = true;
        }
        return d;
      }

      var s = '<svg class="kx-svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="' + esc(src.name || src.symbol) + ' 交互 K 线">';
      // price grid + right axis ticks
      var costY = null, targetY = null, stopY = null;
      if (showCostLine) {
        var acVal = st.costBasis.avgCost;
        if (acVal > yHi) st.costOutOfRange = "above";
        else if (acVal < yLo) st.costOutOfRange = "below";
        else costY = y(acVal);
      }
      if (showPlanLines && isNum(st.planLevels.targetPrice)) {
        var tpVal = st.planLevels.targetPrice;
        if (tpVal > yHi) st.targetOutOfRange = "above";
        else if (tpVal < yLo) st.targetOutOfRange = "below";
        else targetY = y(tpVal);
      }
      if (showPlanLines && isNum(st.planLevels.stopPrice)) {
        var spVal = st.planLevels.stopPrice;
        if (spVal > yHi) st.stopOutOfRange = "above";
        else if (spVal < yLo) st.stopOutOfRange = "below";
        else stopY = y(spVal);
      }
      var refYs = [costY, targetY, stopY].filter(isNum);
      var tickStep = niceStep(yHi - yLo, 4);
      var t0 = Math.ceil(yLo / tickStep) * tickStep;
      for (var tv = t0; tv <= yHi + 1e-9; tv += tickStep) {
        var yy = y(tv);
        if (yy < priceTop + 6 || yy > priceTop + priceH - 4) continue;
        s += '<line x1="' + Lp + '" x2="' + Rp + '" y1="' + yy.toFixed(1) + '" y2="' + yy.toFixed(1) + '" stroke="' + grid + '" stroke-dasharray="2 3"/>';
        var hideForRef = refYs.some(function (ry) { return Math.abs(yy - ry) < 11; });
        s += '<text class="kx-ytick" data-y="' + yy.toFixed(1) + '" x="' + (Rp + 6) + '" y="' + (yy + 3.5).toFixed(1) + '" font-size="10.5" fill="' + txt + '"' + (hideForRef ? ' data-cost-hidden="1" style="visibility:hidden"' : "") + ">" + esc(fmtAxis(tv, cur)) + "</text>";
      }

      // BOLL translucent band fill (behind candles)
      if (indPref.overlay === "BOLL") {
        var upPts = [], dnPts = [];
        for (var i = 0; i < bars.length; i++) {
          var gi = st.offset + i;
          if (isNum(ind.bollUp[gi]) && isNum(ind.bollDn[gi])) {
            upPts.push(x(i).toFixed(1) + "," + y(ind.bollUp[gi]).toFixed(1));
            dnPts.push(x(i).toFixed(1) + "," + y(ind.bollDn[gi]).toFixed(1));
          }
        }
        if (upPts.length >= 2) {
          s += '<polygon points="' + upPts.concat(dnPts.reverse()).join(" ") + '" fill="' + c1 + '" opacity="0.08"/>';
        }
      }

      // Earnings vertical reference guides (behind candles, subtle)
      if (hasVisibleEvents) {
        Object.keys(st.eventMap).forEach(function (k) {
          var idx = Number(k);
          var ex = x(idx);
          s += '<line class="kx-ev-guide" x1="' + ex.toFixed(1) + '" x2="' + ex.toFixed(1) + '" y1="' + priceTop + '" y2="' + (priceTop + priceH - 18) + '" stroke="' + accent + '" stroke-width="1" stroke-dasharray="2 3" opacity="0.24"/>';
        });
      }

      // candles
      bars.forEach(function (b, i) {
        var rising = b.c >= b.o, col = rising ? up : down;
        var cx = x(i);
        s += '<line x1="' + cx.toFixed(1) + '" x2="' + cx.toFixed(1) + '" y1="' + y(b.h).toFixed(1) + '" y2="' + y(b.l).toFixed(1) + '" stroke="' + col + '" stroke-width="1"/>';
        var top = y(Math.max(b.o, b.c)), bh = Math.max(1, Math.abs(y(b.o) - y(b.c)));
        s += '<rect class="kx-candle" x="' + (cx - bw / 2).toFixed(1) + '" y="' + top.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + bh.toFixed(1) + '" fill="' + (rising && !b.closeOnly ? surf : col) + '" stroke="' + col + '" stroke-width="1"/>';
      });

      // Overlay lines
      if (indPref.overlay === "MA") {
        [[ind.ma5, c2], [ind.ma20, c1], [ind.ma60, c4]].forEach(function (m) {
          var d = linePath(m[0], y);
          if (d) s += '<path d="' + d + '" fill="none" stroke="' + m[1] + '" stroke-width="1.2" opacity="0.92"/>';
        });
      } else if (indPref.overlay === "BOLL") {
        [[ind.bollUp, c2, "1.1"], [ind.bollMid, c1, "1.2"], [ind.bollDn, c4, "1.1"]].forEach(function (m) {
          var d = linePath(m[0], y);
          if (d) s += '<path d="' + d + '" fill="none" stroke="' + m[1] + '" stroke-width="' + m[2] + '" opacity="0.9"/>';
        });
      }

      // Helper to render horizontal reference dashed line + right-axis badge
      function drawRefLine(val, py, outDir, col, clsName, dash) {
        if (isNum(py)) {
          var by = Math.max(priceTop, Math.min(priceTop + priceH - 16, py - 8));
          var lbl = (val < 1 && cur !== "KRW") ? val.toFixed(3) : fmtAxis(val, cur);
          s += '<g class="' + clsName + '">' +
            '<line x1="' + Lp + '" x2="' + Rp + '" y1="' + py.toFixed(1) + '" y2="' + py.toFixed(1) + '" stroke="' + col + '" stroke-width="1.35" stroke-dasharray="' + dash + '" opacity="0.92"/>' +
            '<g><rect x="' + (Rp + 2) + '" y="' + by.toFixed(1) + '" width="' + (axisW - 4) + '" height="16" rx="3" fill="' + col + '"/>' +
            '<text x="' + (Rp + axisW / 2) + '" y="' + (by + 11.5).toFixed(1) + '" text-anchor="middle" font-size="10" font-weight="700" fill="#fff">' + esc(lbl) + "</text></g>" +
            "</g>";
        } else if (outDir) {
          var ey = outDir === "above" ? priceTop + 2 : priceTop + priceH - 2;
          s += '<line class="' + clsName + ' is-edge" x1="' + Lp + '" x2="' + Rp + '" y1="' + ey + '" y2="' + ey + '" stroke="' + col + '" stroke-width="1.2" stroke-dasharray="3 3" opacity="0.7"/>';
        }
      }

      if (showCostLine) drawRefLine(st.costBasis.avgCost, costY, st.costOutOfRange, costCol, "kx-cost-layer", "5 3");
      if (showPlanLines && isNum(st.planLevels.targetPrice)) drawRefLine(st.planLevels.targetPrice, targetY, st.targetOutOfRange, up, "kx-target-layer", "4 3");
      if (showPlanLines && isNum(st.planLevels.stopPrice)) drawRefLine(st.planLevels.stopPrice, stopY, st.stopOutOfRange, down, "kx-stop-layer", "4 3");

      // Buy / Sell trade markers (B below candle low, S above candle high)
      if (hasVisibleTrades) {
        var trMinY = priceTop + 9;
        var trMaxY = priceTop + priceH - (hasVisibleEvents ? 27 : 10);
        Object.keys(st.tradeMap).forEach(function (k) {
          var idx = Number(k);
          var grp = st.tradeMap[idx];
          var bar = bars[idx];
          var tx = x(idx);
          if (grp.buys.length) {
            var bLbl = grp.buys.length > 1 ? ("B×" + grp.buys.length) : "B";
            var bW = bLbl.length > 1 ? 24 : 15;
            var bCy = Math.max(trMinY, Math.min(trMaxY, y(bar.l) + 12));
            var bTip = grp.buys.map(function (tr) {
              return "买入 " + tr.date + " " + fmtSharesCompact(tr.shares) + "股 @ " + fmtP(tr.price, cur) + (tr.note ? " · " + tr.note : "");
            }).join(" / ");
            s += '<g class="kx-tr-marker is-buy" data-tr-idx="' + idx + '">' +
              "<title>" + esc(bTip) + "</title>" +
              '<polygon points="' + tx.toFixed(1) + "," + (bCy - 10).toFixed(1) + " " + (tx - 3.2).toFixed(1) + "," + (bCy - 6.5).toFixed(1) + " " + (tx + 3.2).toFixed(1) + "," + (bCy - 6.5).toFixed(1) + '" fill="' + accent + '"/>' +
              '<rect x="' + (tx - bW / 2).toFixed(1) + '" y="' + (bCy - 7).toFixed(1) + '" width="' + bW + '" height="14" rx="4" fill="' + accent + '"/>' +
              '<text x="' + tx.toFixed(1) + '" y="' + (bCy + 3.5).toFixed(1) + '" text-anchor="middle" font-size="9" font-weight="750" fill="' + onAccent + '">' + bLbl + "</text>" +
              "</g>";
          }
          if (grp.sells.length) {
            var sLbl = grp.sells.length > 1 ? ("S×" + grp.sells.length) : "S";
            var sW = sLbl.length > 1 ? 24 : 15;
            var sCy = Math.max(trMinY, Math.min(trMaxY, y(bar.h) - 12));
            var sTip = grp.sells.map(function (tr) {
              return "卖出 " + tr.date + " " + fmtSharesCompact(tr.shares) + "股 @ " + fmtP(tr.price, cur) + (tr.note ? " · " + tr.note : "");
            }).join(" / ");
            s += '<g class="kx-tr-marker is-sell" data-tr-idx="' + idx + '">' +
              "<title>" + esc(sTip) + "</title>" +
              '<polygon points="' + tx.toFixed(1) + "," + (sCy + 10).toFixed(1) + " " + (tx - 3.2).toFixed(1) + "," + (sCy + 6.5).toFixed(1) + " " + (tx + 3.2).toFixed(1) + "," + (sCy + 6.5).toFixed(1) + '" fill="' + c5 + '"/>' +
              '<rect x="' + (tx - sW / 2).toFixed(1) + '" y="' + (sCy - 7).toFixed(1) + '" width="' + sW + '" height="14" rx="4" fill="' + c5 + '"/>' +
              '<text x="' + tx.toFixed(1) + '" y="' + (sCy + 3.5).toFixed(1) + '" text-anchor="middle" font-size="9" font-weight="750" fill="#fff">' + sLbl + "</text>" +
              "</g>";
          }
        });
      }

      // Earnings release date markers along bottom padding of price pane (non-occluding)
      if (hasVisibleEvents) {
        var evCy = priceTop + priceH - 10;
        Object.keys(st.eventMap).forEach(function (k) {
          var idx = Number(k);
          var evs = st.eventMap[idx];
          var ex = x(idx);
          var tipTxt = evs.map(function (ev) {
            return "财报日 " + ev.date + (ev.label ? " · " + ev.label : "") + (ev.form ? " (" + ev.form + ")" : "");
          }).join(" / ");
          s += '<g class="kx-ev-marker" data-ev-idx="' + idx + '">' +
            "<title>" + esc(tipTxt) + "</title>" +
            '<rect x="' + (ex - 7.5).toFixed(1) + '" y="' + (evCy - 7).toFixed(1) + '" width="15" height="14" rx="4" fill="' + surf + '" stroke="' + accent + '" stroke-width="1.2"/>' +
            '<text x="' + ex.toFixed(1) + '" y="' + (evCy + 3.5).toFixed(1) + '" text-anchor="middle" font-size="9.5" font-weight="750" fill="' + accent + '">E</text>' +
            "</g>";
        });
      }

      // separator strip (outside price pane and sub-pane)
      s += '<line x1="0" x2="' + W + '" y1="' + (stripTop + 0.5) + '" y2="' + (stripTop + 0.5) + '" stroke="' + grid + '"/>';
      s += '<text class="kx-sub-readout" x="' + Lp + '" y="' + (stripTop + 14) + '" font-size="10.5" fill="' + txt2 + '"></text>';

      // sub-pane rendering
      if (indPref.sub === "VOL") {
        var vmax = 0;
        bars.forEach(function (b) { vmax = Math.max(vmax, b.v || 0); });
        if (vmax > 0) {
          bars.forEach(function (b, i) {
            if (!(b.v > 0)) return;
            var rising = b.c >= b.o, col = rising ? up : down;
            var vh = Math.max(0.5, b.v / vmax * (volH - 4));
            s += '<rect x="' + (x(i) - bw / 2).toFixed(1) + '" y="' + (volBot - vh).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + vh.toFixed(1) + '" fill="' + col + '" opacity="0.52"/>';
          });
          s += '<text x="' + (Rp + 6) + '" y="' + (stripTop + 14) + '" font-size="10" fill="' + txt + '">最大 ' + esc(fmtVolAxis(vmax)) + "</text>";
        }
      } else if (indPref.sub === "MACD") {
        var mAbs = 0;
        for (var i = 0; i < bars.length; i++) {
          var gi = st.offset + i;
          [ind.dif[gi], ind.dea[gi], ind.macdBar[gi]].forEach(function (v) {
            if (isNum(v)) mAbs = Math.max(mAbs, Math.abs(v));
          });
        }
        if (!(mAbs > 0)) mAbs = 1;
        var mMax = mAbs * 1.15;
        function yM(v) { return volTop + 4 + (1 - (v + mMax) / (2 * mMax)) * (volH - 8); }
        var y0 = yM(0);
        s += '<line x1="' + Lp + '" x2="' + Rp + '" y1="' + y0.toFixed(1) + '" y2="' + y0.toFixed(1) + '" stroke="' + grid + '" stroke-dasharray="2 3"/>';
        for (var i = 0; i < bars.length; i++) {
          var v = ind.macdBar[st.offset + i];
          if (!isNum(v)) continue;
          var col = v >= 0 ? up : down;
          var yy = yM(v);
          var top = Math.min(y0, yy), bh = Math.max(0.6, Math.abs(y0 - yy));
          s += '<rect x="' + (x(i) - bw / 2).toFixed(1) + '" y="' + top.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + bh.toFixed(1) + '" fill="' + col + '" opacity="0.65"/>';
        }
        var dDif = linePath(ind.dif, yM), dDea = linePath(ind.dea, yM);
        if (dDif) s += '<path d="' + dDif + '" fill="none" stroke="' + c1 + '" stroke-width="1.2"/>';
        if (dDea) s += '<path d="' + dDea + '" fill="none" stroke="' + c2 + '" stroke-width="1.2"/>';
        s += '<text x="' + (Rp + 6) + '" y="' + (volTop + 11) + '" font-size="10" fill="' + txt + '">' + esc(fmtMacd(mAbs, cur)) + "</text>";
        s += '<text x="' + (Rp + 6) + '" y="' + (y0 + 3.5).toFixed(1) + '" font-size="10" fill="' + txt + '">0</text>';
        s += '<text x="' + (Rp + 6) + '" y="' + (volBot - 3) + '" font-size="10" fill="' + txt + '">' + esc(fmtMacd(-mAbs, cur)) + "</text>";
      } else if (indPref.sub === "RSI") {
        function yR(v) { return volTop + 4 + (1 - v / 100) * (volH - 8); }
        [70, 50, 30].forEach(function (lv) {
          var yr = yR(lv);
          s += '<line x1="' + Lp + '" x2="' + Rp + '" y1="' + yr.toFixed(1) + '" y2="' + yr.toFixed(1) + '" stroke="' + grid + '" stroke-dasharray="' + (lv === 50 ? "1 3" : "3 3") + '"/>';
          if (lv !== 50) s += '<text x="' + (Rp + 6) + '" y="' + (yr + 3.5).toFixed(1) + '" font-size="10" fill="' + txt + '">' + lv + "</text>";
        });
        [[ind.rsi6, c2], [ind.rsi12, c1], [ind.rsi24, c4]].forEach(function (m) {
          var d = linePath(m[0], yR);
          if (d) s += '<path d="' + d + '" fill="none" stroke="' + m[1] + '" stroke-width="1.2" opacity="0.92"/>';
        });
      } else if (indPref.sub === "RS") {
        if (st.rs) {
          var rLo = 0, rHi = 0;
          for (var ri = 0; ri < bars.length; ri++) {
            if (isNum(st.rs.stockPct[ri])) { rLo = Math.min(rLo, st.rs.stockPct[ri]); rHi = Math.max(rHi, st.rs.stockPct[ri]); }
            if (isNum(st.rs.benchPct[ri])) { rLo = Math.min(rLo, st.rs.benchPct[ri]); rHi = Math.max(rHi, st.rs.benchPct[ri]); }
          }
          var rSpan = (rHi - rLo) || 4;
          rLo -= rSpan * 0.12;
          rHi += rSpan * 0.12;
          function yRs(v) { return volTop + 4 + (1 - (v - rLo) / (rHi - rLo)) * (volH - 8); }
          var yRs0 = yRs(0);
          s += '<line x1="' + Lp + '" x2="' + Rp + '" y1="' + yRs0.toFixed(1) + '" y2="' + yRs0.toFixed(1) + '" stroke="' + grid + '" stroke-dasharray="2 3"/>';
          var dBench = viewLinePath(st.rs.benchPct, yRs);
          var dStock = viewLinePath(st.rs.stockPct, yRs);
          if (dBench) s += '<path class="kx-rs-bench" d="' + dBench + '" fill="none" stroke="' + c2 + '" stroke-width="1.25" stroke-dasharray="4 3" opacity="0.9"/>';
          if (dStock) s += '<path class="kx-rs-stock" d="' + dStock + '" fill="none" stroke="' + accent + '" stroke-width="1.5" opacity="0.96"/>';
          s += '<text x="' + (Rp + 6) + '" y="' + (volTop + 11) + '" font-size="10" fill="' + txt + '">' + esc((rHi > 0 ? "+" : "") + rHi.toFixed(0) + "%") + "</text>";
          if (yRs0 > volTop + 16 && yRs0 < volBot - 12) {
            s += '<text x="' + (Rp + 6) + '" y="' + (yRs0 + 3.5).toFixed(1) + '" font-size="10" fill="' + txt + '">0%</text>';
          }
          s += '<text x="' + (Rp + 6) + '" y="' + (volBot - 3) + '" font-size="10" fill="' + txt + '">' + esc((rLo > 0 ? "+" : "") + rLo.toFixed(0) + "%") + "</text>";
        } else {
          var rsMsg = st.benchState === "loading" ? "正在加载基准行情…" : st.benchState === "error" ? "基准行情暂不可用" : "区间基准数据不足";
          s += '<text x="' + ((Lp + Rp) / 2).toFixed(1) + '" y="' + (volTop + volH / 2 + 4).toFixed(1) + '" text-anchor="middle" font-size="11" fill="' + txt + '">' + esc(rsMsg) + "</text>";
        }
      }

      s += '<line x1="0" x2="' + W + '" y1="' + (volBot + 0.5) + '" y2="' + (volBot + 0.5) + '" stroke="' + grid + '"/>';
      // axis separator
      s += '<line x1="' + (Rp + 0.5) + '" x2="' + (Rp + 0.5) + '" y1="0" y2="' + volBot + '" stroke="' + grid + '"/>';
      // date axis
      var labels = Math.max(2, Math.min(6, Math.floor(pw / 64)));
      var lastX = -Infinity;
      for (var k = 0; k < labels; k++) {
        var i = Math.round(k * (bars.length - 1) / (labels - 1));
        var lx = x(i);
        var txtL = pref.period === "month"
          ? bars[i].d.slice(2, 7).replace("-", "/")
          : (pref.range === "1Y" || pref.period === "week" ? bars[i].d.slice(2, 7).replace("-", "/") : bars[i].d.slice(5).replace("-", "/"));
        var anchor = k === 0 ? "start" : k === labels - 1 ? "end" : "middle";
        var tx = k === 0 ? Math.max(Lp, lx - bw) : k === labels - 1 ? Math.min(Rp, lx + bw) : lx;
        var approxW = txtL.length * 6.2;
        var left = anchor === "start" ? tx : anchor === "end" ? tx - approxW : tx - approxW / 2;
        if (left < lastX + 8) continue;
        lastX = left + approxW;
        s += '<text x="' + tx.toFixed(1) + '" y="' + (H - 6) + '" text-anchor="' + anchor + '" font-size="10.5" fill="' + txt + '">' + esc(txtL) + "</text>";
      }
      // active layer
      s += '<g class="kx-active" style="display:none">' +
        '<rect class="kx-band" y="' + priceTop + '" height="' + (volBot - priceTop) + '" fill="' + accent + '" opacity="0.10"/>' +
        '<line class="kx-vx" y1="' + priceTop + '" y2="' + volBot + '" stroke="' + txt2 + '" stroke-width="1" stroke-dasharray="3 3"/>' +
        '<line class="kx-hy" x1="' + Lp + '" x2="' + Rp + '" stroke="' + accent + '" stroke-width="1" stroke-dasharray="4 3"/>' +
        '<circle class="kx-ring" r="7" fill="none" stroke="' + accent + '" stroke-width="2"/>' +
        '<circle class="kx-dot" r="3" fill="' + accent + '"/>' +
        '<g class="kx-badge"><rect x="' + (Rp + 2) + '" width="' + (axisW - 4) + '" height="18" rx="4" fill="' + accent + '"/><text x="' + (Rp + axisW / 2) + '" text-anchor="middle" font-size="11" font-weight="700" fill="' + onAccent + '"></text></g>' +
        '<g class="kx-dbadge"><rect y="' + (volBot + 2) + '" height="18" rx="4" fill="' + accent + '"/><text y="' + (volBot + 15) + '" text-anchor="middle" font-size="10.5" font-weight="600" fill="' + onAccent + '"></text></g>' +
        "</g>";
      s += "</svg>";
      plot.innerHTML = s;
      st.geom = { W: W, H: H, Lp: Lp, Rp: Rp, step: step, x: x, y: y, priceTop: priceTop, priceH: priceH, axisW: axisW, volBot: volBot };
      bindPlot(plot.querySelector("svg"));
      if (st.active >= 0) paintActive(st.active);
    }

    function prevClose(i) {
      var gi = st.offset + i;
      if (gi > 0) return st.all[gi - 1].c;
      return st.view[i].o;
    }

    function paintActive(i) {
      var g = st.geom, svg = plot.querySelector("svg");
      if (!g || !svg) return;
      var layer = svg.querySelector(".kx-active");
      if (i < 0 || i >= st.view.length) {
        layer.style.display = "none";
        svg.querySelectorAll(".kx-ytick").forEach(function (tk) {
          tk.style.visibility = tk.getAttribute("data-cost-hidden") === "1" ? "hidden" : "";
        });
        svg.querySelectorAll(".kx-ev-marker.is-active, .kx-tr-marker.is-active").forEach(function (m) { m.classList.remove("is-active"); });
        return;
      }
      var b = st.view[i], cx = g.x(i), cy = g.y(b.c);
      layer.style.display = "";
      var band = layer.querySelector(".kx-band");
      var bwid = Math.max(g.step, 3);
      band.setAttribute("x", (cx - bwid / 2).toFixed(1)); band.setAttribute("width", bwid.toFixed(1));
      var vx = layer.querySelector(".kx-vx"); vx.setAttribute("x1", cx.toFixed(1)); vx.setAttribute("x2", cx.toFixed(1));
      var hy = layer.querySelector(".kx-hy"); hy.setAttribute("y1", cy.toFixed(1)); hy.setAttribute("y2", cy.toFixed(1));
      [".kx-ring", ".kx-dot"].forEach(function (sel) { var c = layer.querySelector(sel); c.setAttribute("cx", cx.toFixed(1)); c.setAttribute("cy", cy.toFixed(1)); });
      var badge = layer.querySelector(".kx-badge");
      var by = Math.max(g.priceTop, Math.min(g.priceTop + g.priceH - 18, cy - 9));
      svg.querySelectorAll(".kx-ytick").forEach(function (tk) {
        var ty = +tk.getAttribute("data-y");
        var hideByCost = tk.getAttribute("data-cost-hidden") === "1";
        tk.style.visibility = (hideByCost || (ty + 4 > by - 2 && ty - 9 < by + 20)) ? "hidden" : "";
      });
      svg.querySelectorAll(".kx-ev-marker").forEach(function (m) {
        m.classList.toggle("is-active", Number(m.getAttribute("data-ev-idx")) === i);
      });
      svg.querySelectorAll(".kx-tr-marker").forEach(function (m) {
        m.classList.toggle("is-active", Number(m.getAttribute("data-tr-idx")) === i);
      });
      badge.querySelector("rect").setAttribute("y", by.toFixed(1));
      var bt = badge.querySelector("text");
      bt.setAttribute("y", (by + 13).toFixed(1));
      bt.textContent = (b.c < 1 && cur !== "KRW") ? b.c.toFixed(3) : fmtAxis(b.c, cur);
      var db = layer.querySelector(".kx-dbadge"), dl = pref.period === "month" ? fmtD(b.d).slice(0, 7) : fmtD(b.d), dw = dl.length * 6.4 + 12;
      var dx = Math.max(0, Math.min(g.Rp - dw, cx - dw / 2));
      db.querySelector("rect").setAttribute("x", dx.toFixed(1)); db.querySelector("rect").setAttribute("width", dw.toFixed(1));
      var dt = db.querySelector("text"); dt.setAttribute("x", (dx + dw / 2).toFixed(1)); dt.textContent = dl;
      var ring = layer.querySelector(".kx-ring");
      ring.classList.remove("kx-snap"); void ring.getBoundingClientRect(); ring.classList.add("kx-snap");
    }

    function showReadout(i, active) {
      var bars = st.view;
      if (bars.length < 1) return;
      var idx = i >= 0 ? i : bars.length - 1;
      var b = bars[idx], pc = prevClose(idx);
      var chg = b.c - pc, pct = pc ? (b.c / pc - 1) * 100 : null;
      var per = pref.period === "month" ? "月" : pref.period === "week" ? "周" : "日";
      var dateLabel = pref.period === "month" ? fmtD(b.d).slice(0, 7) + " 当月" : fmtD(b.d) + (pref.period === "week" ? " 当周" : "");
      var evList = (indPref.showEvents && st.eventMap && st.eventMap[idx]) ? st.eventMap[idx] : [];
      var evHtml = evList.length ? '<div class="kx-r-ev">' + evList.map(function (ev) {
        var meta = [ev.label, ev.form].filter(Boolean).join(" · ");
        return '<span class="kx-ev-pill"><i>E</i><b>财报日</b> ' + esc(ev.date) +
          (meta ? " · " + esc(meta) : "") +
          (ev.title ? ' <span class="muted">— ' + esc(ev.title) + "</span>" : "") +
          "</span>";
      }).join("") + "</div>" : "";
      var trGrp = (indPref.showTrades && st.tradeMap && st.tradeMap[idx]) ? st.tradeMap[idx] : null;
      var trHtml = trGrp && trGrp.all.length ? '<div class="kx-r-tr">' + trGrp.all.map(function (tr) {
        var isBuy = tr.side === "buy";
        return '<span class="kx-tr-pill ' + (isBuy ? "is-buy" : "is-sell") + '"><i>' + (isBuy ? "B" : "S") + "</i><b>" + (isBuy ? "买入" : "卖出") + "</b> " +
          esc(fmtSharesCompact(tr.shares)) + " 股 @ " + esc(fmtP(tr.price, cur)) +
          (tr.date !== b.d ? ' <span class="muted">(' + esc(tr.date) + ")</span>" : "") +
          (tr.note ? ' <span class="muted">— ' + esc(tr.note) + "</span>" : "") +
          "</span>";
      }).join("") + "</div>" : "";
      readout.classList.toggle("is-active", !!active);
      readout.setAttribute("data-idx", String(idx));
      readout.setAttribute("data-date", b.d);
      readout.innerHTML =
        '<div class="kx-r1">' +
          '<span class="kx-tag' + (active ? " on" : "") + '">' + (active ? "拖动定位中" : "最新") + "</span>" +
          '<span class="kx-date">' + esc(dateLabel) + "</span>" +
          '<span class="kx-close" data-close="' + b.c + '">' + esc(fmtP(b.c, cur)) + "</span>" +
          '<span class="kx-chg ' + cls(chg) + '">' + esc(fmtChg(chg, cur)) + " (" + esc(fmtPct(pct)) + ")</span>" +
        "</div>" +
        '<div class="kx-r2">' +
          "<span><i>开</i>" + esc(fmtPlain(b.o, cur)) + "</span>" +
          "<span><i>高</i>" + esc(fmtPlain(b.h, cur)) + "</span>" +
          "<span><i>低</i>" + esc(fmtPlain(b.l, cur)) + "</span>" +
          "<span><i>量</i>" + esc(b.v ? fmtVol(b.v) : "—") + "</span>" +
        "</div>" +
        trHtml +
        evHtml +
        '<div class="kx-r3 muted">' + (active ? "当前" + per + "涨跌相对上一" + per + "收盘价" : "显示最新一根 K 线 · 在图表上左右拖动可查看历史") + "</div>";
      updateIndReadouts(st.offset + idx, b);
    }

    function haptic() {
      try { if (navigator.vibrate) navigator.vibrate(6); } catch (e) {}
    }

    function setActive(i, fromUser) {
      if (i < 0 || !st.view.length) return;
      i = Math.max(0, Math.min(st.view.length - 1, i));
      if (i === st.active && st.readoutActive) return;
      var changed = i !== st.active;
      st.active = i;
      st.readoutActive = true;
      paintActive(i);
      showReadout(i, true);
      if (changed && fromUser) {
        haptic();
        readout.classList.remove("kx-pulse"); void readout.offsetWidth; readout.classList.add("kx-pulse");
      }
    }
    function clearActive() {
      st.active = -1; st.pinned = false; st.readoutActive = false;
      paintActive(-1);
      showReadout(-1, false);
    }

    function idxAt(svg, clientX, cachedRect) {
      var g = st.geom, rect = cachedRect || svg.getBoundingClientRect();
      // [FIX-H5] 原先未校验 rect.width > 0，容器未布局或隐藏时产生 NaN 索引导致后续访问 st.view[NaN] 异常
      if (!g || !rect || !rect.width || !isFinite(rect.width) || !g.step) return -1;
      var sx = (clientX - rect.left) * (g.W / rect.width);
      return Math.floor((sx - g.Lp) / g.step);
    }

    function bindPlot(svg) {
      if (!svg) return;
      var hoverRect = null;
      var rafId = 0;
      var pendingX = null;

      function cancelRaf() {
        if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
        pendingX = null;
      }
      function scheduleHover(clientX) {
        pendingX = clientX;
        if (rafId) return;
        rafId = requestAnimationFrame(function () {
          rafId = 0;
          if (pendingX === null || !svg.isConnected) return;
          var x = pendingX;
          pendingX = null;
          if (!hoverRect || !hoverRect.width) hoverRect = svg.getBoundingClientRect();
          setActive(idxAt(svg, x, hoverRect), true);
        });
      }

      svg.addEventListener("mouseenter", function () { hoverRect = svg.getBoundingClientRect(); });
      svg.addEventListener("mousemove", function (e) { scheduleHover(e.clientX); });
      svg.addEventListener("mousedown", function (e) { cancelRaf(); hoverRect = svg.getBoundingClientRect(); setActive(idxAt(svg, e.clientX, hoverRect), true); });
      svg.addEventListener("mouseup", function () { st.pinned = true; });
      svg.addEventListener("mouseleave", function () { hoverRect = null; cancelRaf(); if (!st.pinned) clearActive(); });
      svg.addEventListener("dblclick", function () { cancelRaf(); clearActive(); });

      var ts = null;
      svg.addEventListener("touchstart", function (e) {
        if (!e.touches || e.touches.length !== 1) { ts = null; return; }
        var t = e.touches[0];
        hoverRect = svg.getBoundingClientRect();
        ts = { x: t.clientX, y: t.clientY, mode: "undecided", timer: null };
        ts.timer = setTimeout(function () {
          if (!svg.isConnected) return;
          if (ts && ts.mode === "undecided") { ts.mode = "scrub"; setActive(idxAt(svg, ts.x, hoverRect), true); }
        }, 120);
      }, { passive: true });
      svg.addEventListener("touchmove", function (e) {
        if (!ts || !e.touches || !e.touches.length) return;
        var t = e.touches[0], dx = t.clientX - ts.x, dy = t.clientY - ts.y;
        if (ts.mode === "undecided") {
          if (Math.abs(dx) > 6 && Math.abs(dx) >= Math.abs(dy)) { ts.mode = "scrub"; clearTimeout(ts.timer); }
          else if (Math.abs(dy) > 6 && Math.abs(dy) > Math.abs(dx)) { ts.mode = "scroll"; clearTimeout(ts.timer); return; }
          else return;
        }
        if (ts.mode === "scrub") {
          if (e.cancelable) e.preventDefault();
          scheduleHover(t.clientX);
        }
      }, { passive: false });
      function end(e) {
        if (!ts) return;
        clearTimeout(ts.timer);
        cancelRaf();
        if (ts.mode === "undecided" && e && e.changedTouches && e.changedTouches[0]) {
          setActive(idxAt(svg, e.changedTouches[0].clientX, hoverRect), true);
          ts.mode = "scrub";
        }
        if (ts.mode === "scrub") st.pinned = true;
        hoverRect = null;
        ts = null;
      }
      svg.addEventListener("touchend", end);
      svg.addEventListener("touchcancel", function () { if (ts) clearTimeout(ts.timer); cancelRaf(); hoverRect = null; ts = null; });
    }

    if (host._kxRo) { try { host._kxRo.disconnect(); } catch (e) {} host._kxRo = null; }
    var ro = null;
    if (window.ResizeObserver) {
      var lastW = 0;
      ro = new ResizeObserver(function () {
        if (!plot.isConnected) { ro.disconnect(); return; }
        var w = Math.floor(plot.clientWidth);
        if (st.view.length >= 2 && w && Math.abs(w - lastW) > 1) { lastW = w; draw(); showReadout(st.pinned && st.active >= 0 ? st.active : -1, st.pinned && st.active >= 0); }
      });
      ro.observe(plot);
      host._kxRo = ro;
    }
    host._kxSetEvents = function (rawEvents) {
      var next = normalizeEvents(rawEvents);
      if (JSON.stringify(next) === JSON.stringify(st.events)) return;
      st.events = next;
      renderAuxToggles();
      updateFoot();
      if (st.view.length >= 2) {
        draw();
        showReadout(st.pinned && st.active >= 0 ? st.active : -1, st.pinned && st.active >= 0);
      }
    };
    reload();
  }

  function setEvents(host, rawEvents) {
    if (host && typeof host._kxSetEvents === "function") host._kxSetEvents(rawEvents);
  }

  function unmount(host) {
    if (host && host._kxRo) {
      try { host._kxRo.disconnect(); } catch (e) {}
      host._kxRo = null;
    }
    if (host && host._kxSetEvents) host._kxSetEvents = null;
  }

  window.StockKline = {
    mount: mount,
    unmount: unmount,
    setEvents: setEvents,
    load: load,
    pref: pref,
    indPref: indPref,
    resolveCostBasis: resolveCostBasis,
    resolvePlanLevels: resolvePlanLevels,
    resolveTrades: resolveTrades,
    mapTradesToBars: mapTradesToBars,
    benchmarkFor: benchmarkFor,
    computeRelativeSeries: computeRelativeSeries,
    normalizeEvents: normalizeEvents,
    mapEventsToBars: mapEventsToBars
  };
})();
