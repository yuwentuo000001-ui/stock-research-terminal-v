/* 总览对比 / 我的持仓 / 个股研究：
 *  - 美股（常规盘 + 盘前 / 盘后）：优先拉取 CNBC 公开实时报价（quote.cnbc.com，NASDAQ LS / NYSE Arca + CTA，realTime=true），失败时无缝降级腾讯 qt.gtimg.cn
 *  - A 股（实时）与港股（约延迟 15 分钟）：拉取腾讯证券公开行情（qt.gtimg.cn），失败时沿用 data/stocks.json 收盘快照
 *  - 智能轮询：页面前台可见且美股（04:00–20:00 ET）或 A 股交易时段开启高频刷新（10 秒）；休市或关闭高频时自动降频至 60 秒，切后台暂停
 */
(function () {
  "use strict";
  var TIMEOUT_MS = 10000;
  var FAST_REFRESH_MS = 10000; // 交易时段高频刷新间隔：10 秒
  var SLOW_REFRESH_MS = 60000; // 休市或关闭高频时的刷新间隔：60 秒
  var LS_FAST = "stockdash.liveFast.v1";

  var quotes = {};        // ticker -> {price, pct, prevClose, change, time, currency, key, source, realTime} | null
  var extended = {};      // usTicker -> {type, label, price, change, pct, time, isoTime, volume, source} | null
  var extLastAt = {};     // usTicker -> timestamp(ms)
  var inflight = null;
  var extInflight = null;
  var queuedTickers = [];
  var lastTickers = [];
  var lastAt = 0;
  var lastError = "";     // 整批请求失败原因
  var attempted = false;
  var pollTimer = null;
  var visBound = false;
  var fastMode = loadFastPref();

  function loadFastPref() {
    try {
      if (typeof localStorage !== "undefined") {
        var v = localStorage.getItem(LS_FAST);
        if (v === "0" || v === "false") return false;
      }
    } catch (e) {}
    return true; // 默认开启交易时段 10 秒高频刷新
  }

  function saveFastPref(on) {
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(LS_FAST, on ? "1" : "0");
      }
    } catch (e) {}
  }

  function num(v) { var n = parseFloat(v); return isFinite(n) ? n : null; }
  function cnbcNum(v) {
    if (v === null || v === undefined || v === "") return null;
    var s = String(v).replace(/[,%\s]/g, "");
    if (!s || s === "--" || s === "N/A") return null;
    var n = parseFloat(s);
    return isFinite(n) ? n : null;
  }

  // 腾讯行情代码：美股 usAAPL；港股 hk00700；A 股 sh600519 / sz000858 / bj835185（腾讯未接入韩股 .KS/.KQ）
  function keyOf(ticker) {
    var t = String(ticker || "").toUpperCase();
    if (!t) return null;
    if (/\.HK$/.test(t)) {
      var c = t.replace(/\.HK$/, "");
      while (c.length < 5) c = "0" + c;
      return "hk" + c;
    }
    if (/\.SS$/.test(t)) return "sh" + t.replace(/\.SS$/, "");
    if (/\.SZ$/.test(t)) return "sz" + t.replace(/\.SZ$/, "");
    if (/\.BJ$/.test(t)) return "bj" + t.replace(/\.BJ$/, "");
    if (/\.KS$|\.KQ$/.test(t)) return null;
    // [FIX-H1] 原先 /\./.test(t) 会拦截所有含点号代码（误杀 BRK.B、BF.B 等美股）；改为仅排除其他非美股交易所后缀，放行单字母类别后缀美股
    if (/\./.test(t) && !/^[A-Z0-9]+\.[A-Z]$/.test(t)) return null;
    return "us" + t;
  }

  function isUsTicker(ticker) {
    var k = keyOf(ticker);
    return !!(k && k.indexOf("us") === 0);
  }

  function normQuoteTime(raw) {
    var s = String(raw || "").trim();
    // 腾讯 A 股时间常见为 14 位数字 YYYYMMDDHHmmss（如 20261229150003）
    var m14 = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(s);
    if (m14) return m14[1] + "-" + m14[2] + "-" + m14[3] + " " + m14[4] + ":" + m14[5] + ":" + m14[6];
    if (!/\d{4}[-/]\d{2}[-/]\d{2}/.test(s)) return ""; // 接口没给时间就不显示，不自行补
    return s.replace(/^(\d{4})\/(\d{2})\/(\d{2})/, "$1-$2-$3");
  }

  function normCnbcRegTime(isoRaw, tz, timedate) {
    var iso = String(isoRaw || "").trim();
    var m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(iso);
    if (m) return m[1] + " " + m[2] + (tz ? " " + String(tz).trim() : "");
    var mDate = /^(\d{4}-\d{2}-\d{2})/.exec(iso);
    if (mDate) return mDate[1] + (timedate ? " " + String(timedate).trim() : "");
    return String(timedate || "").trim();
  }

  function normCnbcExtTime(timedate, isoRaw) {
    var td = String(timedate || "").trim();
    if (td) return td;
    var iso = String(isoRaw || "").trim();
    var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2})/.exec(iso);
    return m ? (m[2] + "-" + m[3] + " " + m[4] + " ET") : "";
  }

  function zonedMinutes(now, timeZone) {
    try {
      var parts = new Intl.DateTimeFormat("en-US", {
        timeZone: timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
      }).formatToParts(now);
      var wd = "", hh = 0, mm = 0;
      for (var i = 0; i < parts.length; i++) {
        if (parts[i].type === "weekday") wd = parts[i].value;
        else if (parts[i].type === "hour") hh = Number(parts[i].value === "24" ? 0 : parts[i].value);
        else if (parts[i].type === "minute") mm = Number(parts[i].value);
      }
      if (wd === "Sat" || wd === "Sun") return -1;
      return hh * 60 + mm;
    } catch (e) {
      return -1;
    }
  }

  /**
   * 判断当前是否处于需要高频刷新的活跃交易时段：
   * - 美股（America/New_York，自动夏冬令时）：周一至周五 04:00–20:00（覆盖盘前 + 常规 + 盘后）
   * - A 股（Asia/Shanghai）：周一至周五 09:30–11:30、13:00–15:00
   */
  function isActiveMarketSession(now) {
    var d = (now && typeof now.getTime === "function" && isFinite(now.getTime())) ? new Date(now.getTime()) : new Date();
    var usM = zonedMinutes(d, "America/New_York");
    if (usM >= 240 && usM <= 1200) return true;
    var cnM = zonedMinutes(d, "Asia/Shanghai");
    if ((cnM >= 570 && cnM <= 690) || (cnM >= 780 && cnM <= 900)) return true;
    return false;
  }

  function currentIntervalMs(now) {
    return (fastMode && isActiveMarketSession(now)) ? FAST_REFRESH_MS : SLOW_REFRESH_MS;
  }

  function parseQuotes(text, keyToTickers) {
    var res = {};
    String(text || "").split(";").forEach(function (line) {
      var m = /v_([^=]+)="([^"]*)"/.exec(line);
      if (!m) return;
      var key = m[1], f = m[2].split("~");
      var tks = keyToTickers[key];
      if (!tks || !tks.length) return;
      var primaryTk = tks[0];
      if (f.length < 35 || !f[3]) {
        tks.forEach(function (tk) { res[tk] = null; });
        return;
      }
      var price = num(f[3]);
      if (price === null || price <= 0) {
        tks.forEach(function (tk) { res[tk] = null; });
        return;
      }
      // [FIX-H1] 校验返回代码与请求标的一致：原先非美股直接比对 f[2] === "0700.HK"/"000660.KS"，而腾讯返回的是无后缀代码（如 00700 / 000660 / 600519），导致非美股行情被丢弃
      var suffix = String(f[2] || "").toUpperCase();
      var want = primaryTk.toUpperCase();
      var isCn = key.indexOf("sh") === 0 || key.indexOf("sz") === 0 || key.indexOf("bj") === 0;
      var ok;
      if (key.indexOf("us") === 0) {
        ok = suffix === want || suffix.indexOf(want + ".") === 0;
      } else if (key.indexOf("hk") === 0) {
        var hkCode = key.slice(2).toUpperCase();
        ok = suffix === hkCode || suffix === hkCode.replace(/^0+/, "") || suffix === want;
      } else if (isCn) {
        var cnCode = key.slice(2).toUpperCase();
        ok = suffix === cnCode || suffix === want;
      } else {
        ok = suffix === want;
      }
      if (!ok) {
        tks.forEach(function (tk) { res[tk] = null; });
        return;
      }
      var time = normQuoteTime(f[30]);
      var quoteObj = {
        key: key, price: price, prevClose: num(f[4]), pct: num(f[32]), change: num(f[31]),
        time: time, currency: isCn ? "CNY" : (key.indexOf("hk") === 0 ? (f[75] || "HKD") : (key.indexOf("us") === 0 ? (f[35] || "") : "")),
        source: "tencent", realTime: isCn
      };
      tks.forEach(function (tk) { res[tk] = quoteObj; });
    });
    return res;
  }

  /**
   * 解析 CNBC restQuote JSON，同时提取美股常规盘实时价（regular）与盘前/盘后实时价（extended）。
   * 常规盘（curmktstatus === "REG_MKT"）时 extended 返回 null，避免展示早盘残留盘前价。
   */
  function parseCnbcQuotes(json) {
    var regular = {};
    var extMap = {};
    var root = json && json.FormattedQuoteResult ? json.FormattedQuoteResult.FormattedQuote : null;
    var list = Array.isArray(root) ? root : (root && typeof root === "object" ? [root] : []);
    list.forEach(function (item) {
      if (!item || !item.symbol) return;
      var sym = String(item.symbol).trim().toUpperCase();
      if (!sym) return;
      if (String(item.code) === "1") {
        regular[sym] = null;
        extMap[sym] = null;
        return;
      }
      var curStatus = String(item.curmktstatus || "").trim().toUpperCase();
      var rt = item.realTime === true || String(item.realTime || "").toLowerCase() === "true";

      var regPrice = cnbcNum(item.last);
      if (regPrice !== null && regPrice > 0) {
        var prevClose = cnbcNum(item.previous_day_closing);
        var chg = cnbcNum(item.change);
        var pct = cnbcNum(item.change_pct);
        if (prevClose === null && chg !== null && regPrice - chg > 0) prevClose = regPrice - chg;
        if (pct === null && prevClose && prevClose > 0) pct = ((regPrice - prevClose) / prevClose) * 100;
        regular[sym] = {
          key: "us" + sym,
          price: regPrice,
          prevClose: prevClose,
          change: chg,
          pct: pct,
          time: normCnbcRegTime(item.last_time, item.timeZone, item.last_timedate),
          currency: String(item.currencyCode || "USD").toUpperCase(),
          source: "cnbc",
          realTime: rt,
          curStatus: curStatus
        };
      } else {
        regular[sym] = null;
      }

      if (curStatus === "REG_MKT") {
        extMap[sym] = null;
        return;
      }
      var ext = item.ExtendedMktQuote;
      if (!ext || typeof ext !== "object") { extMap[sym] = null; return; }
      var extType = String(ext.type || curStatus || "").trim().toUpperCase();
      if (extType !== "PRE_MKT" && extType !== "POST_MKT") { extMap[sym] = null; return; }
      var extPrice = cnbcNum(ext.last);
      if (extPrice === null || extPrice <= 0) { extMap[sym] = null; return; }
      extMap[sym] = {
        type: extType,
        label: extType === "PRE_MKT" ? "盘前" : "盘后",
        price: extPrice,
        change: cnbcNum(ext.change),
        pct: cnbcNum(ext.change_pct),
        time: normCnbcExtTime(ext.last_timedate, ext.last_time),
        isoTime: String(ext.last_time || "").trim(),
        volume: String(ext.volume_alt || ext.volume || "").trim(),
        source: "CNBC"
      };
    });
    return { regular: regular, extended: extMap };
  }

  function parseCnbcExtended(json) {
    return parseCnbcQuotes(json).extended;
  }

  function fetchWithTimeout(url) {
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = null;
    var timeout = new Promise(function (_, rej) {
      timer = setTimeout(function () { if (ctrl) ctrl.abort(); rej(new Error("请求超时")); }, TIMEOUT_MS);
    });
    var req = fetch(url, ctrl ? { signal: ctrl.signal, cache: "no-store" } : { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.arrayBuffer();
    }).then(function (b) { return new TextDecoder("gbk").decode(b); });
    return Promise.race([req, timeout]).then(function (t) { clearTimeout(timer); return t; }, function (e) { clearTimeout(timer); throw e; });
  }

  function fetchJsonWithTimeout(url) {
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = null;
    var timeout = new Promise(function (_, rej) {
      timer = setTimeout(function () { if (ctrl) ctrl.abort(); rej(new Error("请求超时")); }, TIMEOUT_MS);
    });
    var req = fetch(url, ctrl ? { signal: ctrl.signal, cache: "no-store" } : { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
    return Promise.race([req, timeout]).then(function (d) { clearTimeout(timer); return d; }, function (e) { clearTimeout(timer); throw e; });
  }

  function fetchCnbcQuotes(usTickers) {
    var syms = [];
    (usTickers || []).forEach(function (t) {
      var u = String(t || "").trim().toUpperCase();
      if (u && isUsTicker(u) && syms.indexOf(u) < 0) syms.push(u);
    });
    if (!syms.length) return Promise.resolve({ regular: {}, extended: {} });
    var url = "https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=" +
      syms.map(encodeURIComponent).join("|") +
      "&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json&events=1";
    return fetchJsonWithTimeout(url).then(function (json) {
      var parsed = parseCnbcQuotes(json);
      var now = Date.now();
      syms.forEach(function (sym) {
        if (Object.prototype.hasOwnProperty.call(parsed.extended, sym)) {
          extended[sym] = parsed.extended[sym];
        } else if (extended[sym] === undefined) {
          extended[sym] = null;
        }
        extLastAt[sym] = now;
      });
      return parsed;
    }, function () {
      // CNBC 偶发超时或受限时静默降级，由腾讯常规盘兜底
      return { regular: {}, extended: {} };
    });
  }

  function rerenderIfOverview() {
    var SD = window.StockDash;
    if (!SD || !SD.state) return;
    if (SD.state.tab === "overview") {
      if (typeof SD.refreshOverviewDom === "function") SD.refreshOverviewDom();
      else if (SD.render) SD.render();
    } else if (SD.state.tab === "today" && SD.render) {
      SD.render();
    } else if (SD.state.tab === "stocks") {
      // [FIX-B4] 个股研究页实时报价到达后仅局部刷新顶部报价、自选芯片与行情卡片，不整页重绘避免重载 K 线 / TradingView iframe
      if (typeof SD.refreshStockQuoteDom === "function") SD.refreshStockQuoteDom();
      if (window.StockDashHooks && typeof window.StockDashHooks.refreshDynExtendedDom === "function") {
        window.StockDashHooks.refreshDynExtendedDom();
      }
    }
  }

  function rememberTickers(tickers) {
    (tickers || []).forEach(function (t) {
      if (t && lastTickers.indexOf(t) < 0) lastTickers.push(t);
    });
  }

  function scheduleNextPoll() {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    if (typeof setTimeout !== "function") return;
    // 仅在真实浏览器文档环境下启用自动轮询，避免 Node 单元测试事件循环挂起
    if (typeof document === "undefined" || typeof document.visibilityState !== "string") return;
    if (!lastTickers.length) return;
    var delay = currentIntervalMs();
    pollTimer = setTimeout(function () {
      pollTimer = null;
      if (document.hidden || !lastTickers.length) { scheduleNextPoll(); return; }
      var SD = window.StockDash;
      var tab = SD && SD.state ? SD.state.tab : "";
      if (tab !== "overview" && tab !== "stocks" && tab !== "today") { scheduleNextPoll(); return; }
      if (inflight) { scheduleNextPoll(); return; }
      if (Date.now() - lastAt < currentIntervalMs() - 800) { scheduleNextPoll(); return; }
      request(lastTickers.slice());
    }, delay);
    if (pollTimer && typeof pollTimer.unref === "function") pollTimer.unref();

    if (!visBound && typeof document.addEventListener === "function") {
      visBound = true;
      document.addEventListener("visibilitychange", function () {
        if (document.hidden || inflight || !lastTickers.length) return;
        var SD = window.StockDash;
        var tab = SD && SD.state ? SD.state.tab : "";
        if (tab !== "overview" && tab !== "stocks" && tab !== "today") return;
        if (Date.now() - lastAt >= currentIntervalMs()) request(lastTickers.slice());
        else scheduleNextPoll();
      });
    }
  }

  function request(tickers) {
    var keyToTickers = {}, keys = [], usTickers = [];
    tickers.forEach(function (tk) {
      var k = keyOf(tk);
      if (!k) { quotes[tk] = null; return; }
      if (!keyToTickers[k]) { keyToTickers[k] = [tk]; keys.push(k); }
      else if (keyToTickers[k].indexOf(tk) < 0) { keyToTickers[k].push(tk); }
      if (k.indexOf("us") === 0 && usTickers.indexOf(tk) < 0) usTickers.push(tk);
    });
    attempted = true;
    lastAt = Date.now();
    rememberTickers(tickers);
    if (!keys.length) { scheduleNextPoll(); return Promise.resolve(); }

    var tencentRes = {};
    var tencentErr = "";
    var pTencent = fetchWithTimeout("https://qt.gtimg.cn/q=" + keys.join(",")).then(function (t) {
      tencentRes = parseQuotes(t, keyToTickers);
    }, function (e) {
      tencentErr = (e && e.message) || "请求失败";
    });

    var cnbcRes = { regular: {}, extended: {} };
    var pCnbc = usTickers.length ? fetchCnbcQuotes(usTickers).then(function (r) { cnbcRes = r; }) : Promise.resolve();

    inflight = Promise.all([pTencent, pCnbc]).then(function () {
      var anyOk = false;
      keys.forEach(function (k) {
        keyToTickers[k].forEach(function (tk) {
          var cq = cnbcRes.regular[tk];
          var tq = tencentRes[tk];
          // 美股优先采用 CNBC realTime=true 实时价；CNBC 未返回或非实时时无缝降级腾讯
          var chosen = null;
          if (cq && cq.price > 0 && (cq.realTime || !tq)) chosen = cq;
          else if (tq) chosen = tq;
          else if (cq && cq.price > 0) chosen = cq;
          if (chosen) {
            quotes[tk] = chosen;
            anyOk = true;
          } else if (!quotes[tk]) {
            quotes[tk] = null;
          }
        });
      });
      lastError = anyOk ? "" : tencentErr;
      inflight = null;
      rerenderIfOverview();
      scheduleNextPoll();
      if (queuedTickers.length) {
        var pending = queuedTickers.filter(function (tk) { return quotes[tk] === undefined; });
        queuedTickers = [];
        if (pending.length) request(pending);
      }
    });
    return inflight;
  }

  // 由总览页/今日关注渲染时调用：tickers = 当前自选 + 持仓
  function ensure(tickers) {
    tickers = (tickers || []).map(function (t) { return String(t || "").toUpperCase(); }).filter(Boolean);
    rememberTickers(tickers);
    if (inflight) {
      tickers.forEach(function (t) {
        if (quotes[t] === undefined && queuedTickers.indexOf(t) < 0) queuedTickers.push(t);
      });
      return;
    }
    var missing = tickers.some(function (t) { return quotes[t] === undefined; });
    if (!attempted || missing || Date.now() - lastAt > currentIntervalMs()) request(tickers);
    else scheduleNextPoll();
  }

  // 供搜索打开的动态美股单独拉取 CNBC 盘前/盘后实时价（不重复请求腾讯常规盘接口）
  function ensureExtended(tickers, force) {
    var now = Date.now();
    var ttl = currentIntervalMs();
    var need = [];
    (tickers || []).forEach(function (t) {
      var u = String(t || "").trim().toUpperCase();
      if (!u || !isUsTicker(u)) return;
      rememberTickers([u]);
      if (force || !extLastAt[u] || (now - extLastAt[u] > ttl)) {
        if (need.indexOf(u) < 0) need.push(u);
      }
    });
    scheduleNextPoll();
    if (!need.length) return Promise.resolve({});
    if (extInflight && !force) return extInflight;
    extInflight = fetchCnbcQuotes(need).then(function (res) {
      extInflight = null;
      rerenderIfOverview();
      return res.extended;
    });
    return extInflight;
  }

  // 手动强制刷新实时报价（绕过节流；已有在途请求时等待完成后再发起全量强刷）
  function refresh(tickers) {
    tickers = (tickers || []).map(function (t) { return String(t || "").toUpperCase(); }).filter(Boolean);
    if (inflight) {
      return inflight.then(function () {
        return request(tickers);
      });
    }
    return request(tickers);
  }

  function isFastMode() { return !!fastMode; }
  function setFastMode(on) {
    fastMode = !!on;
    saveFastPref(fastMode);
    scheduleNextPoll();
    rerenderIfOverview();
    if (fastMode && isActiveMarketSession() && !inflight && lastTickers.length && Date.now() - lastAt >= FAST_REFRESH_MS) {
      request(lastTickers.slice());
    }
  }

  function get(ticker) {
    var q = quotes[String(ticker || "").toUpperCase()];
    return q || null;
  }
  function getExtended(ticker) {
    var e = extended[String(ticker || "").toUpperCase()];
    return e || null;
  }
  function isPending(ticker) {
    return quotes[String(ticker || "").toUpperCase()] === undefined;
  }
  function isLoading() { return !!inflight; }
  function lastUpdatedAt() { return lastAt; }

  function snapshotSource(s) {
    var src = s && s.source ? String(s.source) : "";
    var m = /行情[^：:]*[：:]\s*([^；;]+)/.exec(src);
    return m ? m[1].trim() : "Yahoo Finance";
  }

  function labelFor(ticker, quoteObj) {
    var t = String(ticker || "").toUpperCase();
    if (/\.HK$/.test(t)) return "延迟报价（约15分）· 腾讯证券";
    if (/\.(SS|SZ|BJ)$/.test(t)) return "即时报价 · 腾讯证券";
    var q = quoteObj || quotes[t];
    if (q && q.source === "cnbc" && q.realTime) return "实时报价 · CNBC";
    return "常规盘报价 · 腾讯证券";
  }

  function shortTagFor(ticker, quoteObj) {
    var t = String(ticker || "").toUpperCase();
    if (/\.HK$/.test(t)) return "延迟15分";
    if (/\.(SS|SZ|BJ)$/.test(t)) return "实时";
    var q = quoteObj || quotes[t];
    if (q && q.source === "cnbc" && q.realTime) return "实时";
    return "常规盘";
  }

  // 返回某只股票在总览/持仓中的报价状态说明
  function describe(ticker, snapshotStock) {
    var q = get(ticker);
    if (q) return { kind: "live", label: labelFor(ticker, q), shortTag: shortTagFor(ticker, q), delayed: /\.HK$/i.test(String(ticker || "")), time: q.time };
    var date = snapshotStock && snapshotStock.lastCloseDate ? snapshotStock.lastCloseDate : "";
    if (isPending(ticker)) return { kind: "pending", label: "收盘快照 · " + snapshotSource(snapshotStock), time: date, pending: true };
    var why = !keyOf(ticker) ? "该市场未接入即时报价" : lastError ? "即时报价获取失败" : "未取得即时报价";
    return { kind: "snapshot", label: "收盘快照 · " + snapshotSource(snapshotStock), time: date, why: why };
  }

  function statusOf(tickers) {
    var live = [], snap = [], pending = [];
    tickers.forEach(function (t) {
      if (get(t)) live.push(t); else if (isPending(t)) pending.push(t); else snap.push(t);
    });
    return { live: live, snap: snap, pending: pending, error: lastError, attempted: attempted };
  }

  window.StockLiveQuotes = {
    ensure: ensure, ensureExtended: ensureExtended, refresh: refresh, isLoading: isLoading, lastUpdatedAt: lastUpdatedAt,
    isFastMode: isFastMode, setFastMode: setFastMode, currentIntervalMs: currentIntervalMs, isActiveMarketSession: isActiveMarketSession,
    get: get, getExtended: getExtended, isPending: isPending, describe: describe, statusOf: statusOf, keyOf: keyOf,
    labelFor: labelFor, shortTagFor: shortTagFor, _parse: parseQuotes, _parseCnbc: parseCnbcQuotes, _parseExtended: parseCnbcExtended
  };
})();
