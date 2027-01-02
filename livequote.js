/* 总览对比 / 我的持仓 / 个股研究：
 *  - 美股（可选档位 2）：填写个人 Finnhub API Key（仅存本地 localStorage）后直连 wss://ws.finnhub.io 逐笔实时推送（< 1 秒，500ms 渲染节流）
 *  - 美股（默认档位 1）：并行拉取 CNBC 公开实时报价（quote.cnbc.com，NASDAQ LS / NYSE Arca + CTA，realTime=true），失败时无缝降级腾讯 qt.gtimg.cn
 *  - A 股（实时）与港股（约延迟 15 分钟）：拉取腾讯证券公开行情（qt.gtimg.cn），失败时沿用 data/stocks.json 收盘快照
 *  - 智能轮询：页面前台可见且美股（04:00–20:00 ET）或 A 股交易时段开启高频刷新（10 秒）；休市或关闭高频时自动降频至 60 秒，切后台暂停并释放 WebSocket 连接
 */
(function () {
  "use strict";
  var TIMEOUT_MS = 10000;
  var FAST_REFRESH_MS = 10000; // 交易时段高频刷新间隔：10 秒
  var SLOW_REFRESH_MS = 60000; // 休市或关闭高频时的刷新间隔：60 秒
  var WS_RENDER_THROTTLE_MS = 500; // 逐笔推送最大渲染频率：每 500ms 局部刷新一次 DOM，防高频卡顿
  var WS_MAX_SYMBOLS = 25;         // Finnhub 免费版单连接上限保护
  var LS_FAST = "stockdash.liveFast.v1";
  var LS_FINNHUB = "stockdash.finnhubKey.v1";

  var quotes = {};        // ticker -> {price, pct, prevClose, change, time, currency, key, source, realTime, tradeTs} | null
  var quoteAt = {};       // ticker -> timestamp(ms)
  var extended = {};      // usTicker -> {type, label, price, change, pct, time, isoTime, volume, source, tradeTs} | null
  var extLastAt = {};     // usTicker -> timestamp(ms)
  var inflight = null;
  var extInflight = null;
  var cnbcInflight = {};  // sortedSymbolsKey -> Promise
  var queuedTickers = [];
  var lastTickers = [];
  var lastAt = 0;
  var lastError = "";     // 整批请求失败原因
  var attempted = false;
  var pollTimer = null;
  var visBound = false;
  var fastMode = loadFastPref();

  // Finnhub WebSocket 状态
  var finnhubKey = loadFinnhubKey();
  var ws = null;
  var wsStatus = finnhubKey ? "paused" : "off"; // off | connecting | connected | paused | error
  var wsError = "";
  var wsAuthFailed = false;
  var wsIntentionalClose = false;
  var wsSubscribed = {};
  var wsReconnectTimer = null;
  var wsBackoffMs = 2000;
  var wsRenderTimer = null;
  var wsLastTradeAt = 0;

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

  function loadFinnhubKey() {
    try {
      if (typeof localStorage !== "undefined") {
        return String(localStorage.getItem(LS_FINNHUB) || "").trim();
      }
    } catch (e) {}
    return "";
  }

  function saveFinnhubKey(key) {
    try {
      if (typeof localStorage !== "undefined") {
        if (key) localStorage.setItem(LS_FINNHUB, key);
        else localStorage.removeItem(LS_FINNHUB);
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

  function zonedDetail(now, timeZone) {
    try {
      var parts = new Intl.DateTimeFormat("en-US", {
        timeZone: timeZone, year: "numeric", month: "2-digit", day: "2-digit",
        weekday: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
      }).formatToParts(now);
      var m = {};
      for (var i = 0; i < parts.length; i++) {
        if (parts[i].type !== "literal") m[parts[i].type] = parts[i].value;
      }
      var hh = Number(m.hour === "24" ? 0 : m.hour);
      var mm = Number(m.minute || 0);
      var ss = Number(m.second || 0);
      return {
        dateStr: m.year + "-" + m.month + "-" + m.day,
        timeStr: (hh < 10 ? "0" : "") + hh + ":" + (mm < 10 ? "0" : "") + mm + ":" + (ss < 10 ? "0" : "") + ss,
        shortTime: (hh < 10 ? "0" : "") + hh + ":" + (mm < 10 ? "0" : "") + mm,
        isWeekend: m.weekday === "Sat" || m.weekday === "Sun",
        minutes: hh * 60 + mm
      };
    } catch (e) {
      return null;
    }
  }

  function zonedMinutes(now, timeZone) {
    var z = zonedDetail(now, timeZone);
    return (!z || z.isWeekend) ? -1 : z.minutes;
  }

  function usSessionAt(tsMs) {
    var d = new Date(tsMs);
    var z = zonedDetail(d, "America/New_York");
    if (!z || z.isWeekend) return { session: "closed", dateStr: z ? z.dateStr : "", timeStr: z ? z.timeStr : "", shortTime: z ? z.shortTime : "" };
    var session = "closed";
    if (z.minutes >= 240 && z.minutes < 570) session = "pre";
    else if (z.minutes >= 570 && z.minutes <= 960) session = "regular";
    else if (z.minutes > 960 && z.minutes <= 1200) session = "post";
    return { session: session, dateStr: z.dateStr, timeStr: z.timeStr, shortTime: z.shortTime };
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
    var inflightKey = syms.slice().sort().join("|");
    if (cnbcInflight[inflightKey]) return cnbcInflight[inflightKey];
    var url = "https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=" +
      syms.map(encodeURIComponent).join("|") +
      "&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json&events=1";
    var req = fetchJsonWithTimeout(url).then(function (json) {
      delete cnbcInflight[inflightKey];
      var parsed = parseCnbcQuotes(json);
      var now = Date.now();
      syms.forEach(function (sym) {
        if (Object.prototype.hasOwnProperty.call(parsed.extended, sym)) {
          var incomingExt = parsed.extended[sym];
          var curExt = extended[sym];
          // 若 Finnhub WS 刚刚在 30 秒内推送了更新的盘前/盘后成交，仅补充成交量不倒退价格
          if (incomingExt && curExt && curExt.source === "Finnhub WS" && curExt.tradeTs && (now - curExt.tradeTs < 30000)) {
            if (incomingExt.volume) curExt.volume = incomingExt.volume;
          } else {
            extended[sym] = incomingExt;
          }
        } else if (extended[sym] === undefined) {
          extended[sym] = null;
        }
        extLastAt[sym] = now;
      });
      return parsed;
    }, function () {
      delete cnbcInflight[inflightKey];
      // CNBC 偶发超时或受限时静默降级，由腾讯常规盘兜底
      return { regular: {}, extended: {} };
    });
    cnbcInflight[inflightKey] = req;
    return req;
  }

  function rerenderIfOverview() {
    var SD = window.StockDash;
    if (!SD || !SD.state) return;
    if (typeof SD.refreshFinnhubModalStatus === "function") SD.refreshFinnhubModalStatus();
    if (SD.state.tab === "overview") {
      if (typeof SD.refreshOverviewDom === "function") SD.refreshOverviewDom();
      else if (SD.render) SD.render();
    } else if (SD.state.tab === "today") {
      if (window.StockToday && typeof window.StockToday.patchLiveDom === "function") {
        window.StockToday.patchLiveDom();
      } else if (SD.render) {
        SD.render();
      }
    } else if (SD.state.tab === "stocks") {
      // [FIX-B4] 个股研究页实时报价到达后仅局部刷新顶部报价、自选芯片与行情卡片，不整页重绘避免重载 K 线 / TradingView iframe
      if (typeof SD.refreshStockQuoteDom === "function") SD.refreshStockQuoteDom();
      if (window.StockDashHooks && typeof window.StockDashHooks.refreshDynExtendedDom === "function") {
        window.StockDashHooks.refreshDynExtendedDom();
      }
    }
  }

  function scheduleWsRender() {
    if (wsRenderTimer) return;
    wsRenderTimer = setTimeout(function () {
      wsRenderTimer = null;
      rerenderIfOverview();
    }, WS_RENDER_THROTTLE_MS);
    if (wsRenderTimer && typeof wsRenderTimer.unref === "function") wsRenderTimer.unref();
  }

  /**
   * 处理 Finnhub WebSocket 逐笔成交：
   * - 常规盘（09:30–16:00 ET）：更新主价 quotes[sym]（沿用 CNBC/腾讯的 prevClose 计算日涨跌幅）
   * - 盘前/盘后（04:00–09:29 / 16:01–20:00 ET）：仅更新 extended[sym]，不覆盖常规收盘价
   */
  function handleFinnhubTrades(trades) {
    if (!Array.isArray(trades) || !trades.length) return false;
    var latestBySym = {};
    for (var i = 0; i < trades.length; i++) {
      var tr = trades[i];
      if (!tr || !tr.s) continue;
      var sym = String(tr.s).trim().toUpperCase();
      var price = num(tr.p);
      var ts = num(tr.t) || Date.now();
      if (!sym || price === null || price <= 0) continue;
      if (!latestBySym[sym] || ts >= latestBySym[sym].t) {
        latestBySym[sym] = { sym: sym, p: price, t: ts, v: num(tr.v) };
      }
    }
    var updated = false;
    Object.keys(latestBySym).forEach(function (sym) {
      var item = latestBySym[sym];
      var sess = usSessionAt(item.t);
      var curQ = quotes[sym];
      if (sess.session === "pre" || sess.session === "post") {
        var refClose = curQ && isFinite(curQ.price) && curQ.price > 0 ? curQ.price : null;
        var prevExt = extended[sym];
        extended[sym] = {
          type: sess.session === "pre" ? "PRE_MKT" : "POST_MKT",
          label: sess.session === "pre" ? "盘前" : "盘后",
          price: item.p,
          change: refClose !== null ? item.p - refClose : null,
          pct: refClose !== null ? ((item.p - refClose) / refClose) * 100 : null,
          time: sess.shortTime ? (sess.shortTime + " ET") : "",
          isoTime: new Date(item.t).toISOString(),
          volume: (prevExt && prevExt.volume) ? prevExt.volume : "",
          source: "Finnhub WS",
          tradeTs: item.t
        };
        updated = true;
      } else {
        var prevClose = curQ && isFinite(curQ.prevClose) && curQ.prevClose > 0 ? curQ.prevClose : null;
        quotes[sym] = {
          key: "us" + sym,
          price: item.p,
          prevClose: prevClose,
          change: prevClose !== null ? item.p - prevClose : (curQ ? curQ.change : null),
          pct: prevClose !== null ? ((item.p - prevClose) / prevClose) * 100 : (curQ ? curQ.pct : null),
          time: sess.dateStr ? (sess.dateStr + " " + sess.timeStr + " ET") : (curQ ? curQ.time : ""),
          currency: "USD",
          source: "finnhub_ws",
          realTime: true,
          tradeTs: item.t
        };
        quoteAt[sym] = Date.now();
        updated = true;
      }
      wsLastTradeAt = Math.max(wsLastTradeAt, item.t);
    });
    if (updated) scheduleWsRender();
    return updated;
  }

  function trackedUsTickers() {
    var out = [];
    for (var i = 0; i < lastTickers.length; i++) {
      var tk = lastTickers[i];
      if (isUsTicker(tk) && out.indexOf(tk) < 0) {
        out.push(tk);
        if (out.length >= WS_MAX_SYMBOLS) break;
      }
    }
    return out;
  }

  function syncWsSubscriptions() {
    if (!ws || ws.readyState !== 1) return;
    var want = trackedUsTickers();
    var wantMap = {};
    want.forEach(function (s) { wantMap[s] = true; });
    Object.keys(wsSubscribed).forEach(function (s) {
      if (!wantMap[s]) {
        try { ws.send(JSON.stringify({ type: "unsubscribe", symbol: s })); } catch (e) {}
        delete wsSubscribed[s];
      }
    });
    want.forEach(function (s) {
      if (!wsSubscribed[s]) {
        try {
          ws.send(JSON.stringify({ type: "subscribe", symbol: s }));
          wsSubscribed[s] = true;
        } catch (e) {}
      }
    });
  }

  function disconnectWs(nextStatus) {
    if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
    wsSubscribed = {};
    if (ws) {
      wsIntentionalClose = true;
      try { ws.close(); } catch (e) {}
      ws = null;
    }
    wsStatus = nextStatus || (finnhubKey ? "paused" : "off");
  }

  function scheduleWsReconnect() {
    if (wsReconnectTimer || !finnhubKey || wsAuthFailed) return;
    if (typeof document !== "undefined" && document.hidden) return;
    var delay = wsBackoffMs;
    wsBackoffMs = Math.min(30000, wsBackoffMs * 2);
    wsReconnectTimer = setTimeout(function () {
      wsReconnectTimer = null;
      connectWs();
    }, delay);
    if (wsReconnectTimer && typeof wsReconnectTimer.unref === "function") wsReconnectTimer.unref();
  }

  function connectWs() {
    if (!finnhubKey) { disconnectWs("off"); return; }
    if (wsAuthFailed) return;
    if (typeof document !== "undefined" && document.hidden) { wsStatus = "paused"; return; }
    var WS = typeof window !== "undefined" ? window.WebSocket : null;
    if (typeof WS !== "function") return;
    if (!trackedUsTickers().length) return;
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) {
      syncWsSubscriptions();
      return;
    }
    if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
    wsIntentionalClose = false;
    wsStatus = "connecting";
    wsError = "";
    try {
      var sock = new WS("wss://ws.finnhub.io?token=" + encodeURIComponent(finnhubKey));
      ws = sock;
      sock.onopen = function () {
        if (ws !== sock) return;
        wsStatus = "connected";
        wsError = "";
        wsBackoffMs = 2000;
        wsSubscribed = {};
        syncWsSubscriptions();
        rerenderIfOverview();
      };
      sock.onmessage = function (ev) {
        if (ws !== sock) return;
        var msg = null;
        try { msg = JSON.parse(ev && ev.data ? ev.data : ""); } catch (e) { return; }
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "error") {
          var emsg = String(msg.msg || "连接异常");
          wsError = emsg;
          wsStatus = "error";
          if (/invalid|auth|token|key|401|403/i.test(emsg)) {
            wsAuthFailed = true;
            disconnectWs("error");
          }
          rerenderIfOverview();
          return;
        }
        if (msg.type === "trade" && Array.isArray(msg.data)) {
          handleFinnhubTrades(msg.data);
        }
      };
      sock.onerror = function () {
        if (ws !== sock) return;
        if (!wsError) wsError = "连接失败（已自动降级 CNBC）";
        wsStatus = "error";
      };
      sock.onclose = function (ev) {
        if (ws !== sock) return;
        ws = null;
        wsSubscribed = {};
        if (wsIntentionalClose) {
          wsIntentionalClose = false;
          return;
        }
        if (ev && (ev.code === 4001 || ev.code === 4003 || ev.code === 1008)) {
          wsAuthFailed = true;
          wsError = "API Key 无效或连接超限（单 Key 仅支持 1 个连接）";
          wsStatus = "error";
          rerenderIfOverview();
          return;
        }
        if (typeof document !== "undefined" && document.hidden) {
          wsStatus = "paused";
          return;
        }
        wsStatus = "error";
        if (!wsError) wsError = "连接中断，自动重连中";
        rerenderIfOverview();
        scheduleWsReconnect();
      };
    } catch (e) {
      ws = null;
      wsStatus = "error";
      wsError = (e && e.message) || "无法建立 WebSocket";
      rerenderIfOverview();
    }
  }

  function rememberTickers(tickers) {
    var added = false;
    (tickers || []).forEach(function (t) {
      if (t && lastTickers.indexOf(t) < 0) {
        lastTickers.push(t);
        added = true;
      }
    });
    if (added && finnhubKey && !wsAuthFailed) {
      if (ws && ws.readyState === 1) syncWsSubscriptions();
      else connectWs();
    }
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
        if (document.hidden) {
          if (finnhubKey && ws) disconnectWs("paused");
          return;
        }
        if (finnhubKey && !wsAuthFailed) connectWs();
        if (inflight || !lastTickers.length) return;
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
    if (finnhubKey && usTickers.length && !wsAuthFailed) connectWs();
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
      var now = Date.now();
      keys.forEach(function (k) {
        keyToTickers[k].forEach(function (tk) {
          var cq = cnbcRes.regular[tk];
          var tq = tencentRes[tk];
          var existing = quotes[tk];
          // 美股优先采用 CNBC realTime=true 实时价；CNBC 未返回或非实时时无缝降级腾讯
          var chosen = null;
          if (cq && cq.price > 0 && (cq.realTime || !tq)) chosen = cq;
          else if (tq) chosen = tq;
          else if (cq && cq.price > 0) chosen = cq;

          // 若 Finnhub WS 刚在 30 秒内推送了更新的逐笔成交，不回退价格，只用 CNBC/腾讯补全 prevClose
          if (existing && existing.source === "finnhub_ws" && existing.tradeTs && (now - existing.tradeTs < 30000)) {
            if (chosen && chosen.prevClose && chosen.prevClose > 0 && !existing.prevClose) {
              existing.prevClose = chosen.prevClose;
              existing.change = existing.price - chosen.prevClose;
              existing.pct = ((existing.price - chosen.prevClose) / chosen.prevClose) * 100;
            }
            anyOk = true;
            return;
          }
          if (chosen) {
            quotes[tk] = chosen;
            quoteAt[tk] = now;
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

  // 将搜索/对比模块刚拉回的腾讯行情同步进共享缓存（不覆盖更新的 Finnhub 逐笔或 CNBC 实时报价）
  function tickerFromTencentKey(k) {
    var s = String(k || "");
    if (s.indexOf("us") === 0) return s.slice(2).toUpperCase();
    if (s.indexOf("hk") === 0) {
      var hc = s.slice(2).replace(/^0+/, "") || "0";
      while (hc.length < 4) hc = "0" + hc;
      return hc + ".HK";
    }
    if (s.indexOf("sh") === 0) return s.slice(2) + ".SS";
    if (s.indexOf("sz") === 0) return s.slice(2) + ".SZ";
    if (s.indexOf("bj") === 0) return s.slice(2) + ".BJ";
    return "";
  }

  function seedFromTencent(keyMap) {
    if (!keyMap || typeof keyMap !== "object") return 0;
    var now = Date.now();
    var seeded = 0;
    Object.keys(keyMap).forEach(function (k) {
      var src = keyMap[k];
      if (!src || !isFinite(src.price) || src.price <= 0) return;
      var tk = tickerFromTencentKey(k);
      if (!tk) return;
      var existing = quotes[tk];
      if (existing && (existing.source === "finnhub_ws" || (existing.source === "cnbc" && existing.realTime)) && quoteAt[tk] && (now - quoteAt[tk] < SLOW_REFRESH_MS)) {
        return;
      }
      var isCn = k.indexOf("sh") === 0 || k.indexOf("sz") === 0 || k.indexOf("bj") === 0;
      quotes[tk] = {
        key: k,
        price: src.price,
        prevClose: isFinite(src.prevClose) ? src.prevClose : null,
        pct: isFinite(src.pct) ? src.pct : null,
        change: isFinite(src.change) ? src.change : null,
        time: src.time || "",
        currency: src.currency || (isCn ? "CNY" : (k.indexOf("hk") === 0 ? "HKD" : "USD")),
        source: "tencent",
        realTime: isCn
      };
      quoteAt[tk] = now;
      seeded++;
    });
    return seeded;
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

  function getFinnhubKey() { return finnhubKey; }
  function setFinnhubKey(nextKey) {
    var cleaned = String(nextKey || "").trim();
    finnhubKey = cleaned;
    saveFinnhubKey(cleaned);
    wsAuthFailed = false;
    wsError = "";
    wsBackoffMs = 2000;
    if (!cleaned) {
      disconnectWs("off");
    } else {
      if (!trackedUsTickers().length && window.StockDash && window.StockDash.state && Array.isArray(window.StockDash.state.stocks)) {
        rememberTickers(window.StockDash.state.stocks.filter(function (s) { return s && !s.preview && s.ticker; }).map(function (s) { return String(s.ticker).toUpperCase(); }));
      }
      disconnectWs("connecting");
      connectWs();
    }
    rerenderIfOverview();
  }
  function getWsState() {
    return {
      configured: !!finnhubKey,
      status: finnhubKey ? wsStatus : "off",
      error: wsError,
      subscribed: Object.keys(wsSubscribed),
      lastTradeAt: wsLastTradeAt
    };
  }

  function get(ticker) {
    var q = quotes[String(ticker || "").toUpperCase()];
    return q || null;
  }
  function getFresh(ticker, maxAgeMs) {
    var tk = String(ticker || "").toUpperCase();
    var q = quotes[tk];
    if (!q) return null;
    var at = quoteAt[tk] || lastAt || 0;
    var ttl = typeof maxAgeMs === "number" && maxAgeMs > 0 ? maxAgeMs : currentIntervalMs();
    return (Date.now() - at <= ttl) ? q : null;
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
    if (q && q.source === "finnhub_ws") return "逐笔实时 · Finnhub";
    if (q && q.source === "cnbc" && q.realTime) return "实时报价 · CNBC";
    return "常规盘报价 · 腾讯证券";
  }

  function shortTagFor(ticker, quoteObj) {
    var t = String(ticker || "").toUpperCase();
    if (/\.HK$/.test(t)) return "延迟15分";
    if (/\.(SS|SZ|BJ)$/.test(t)) return "实时";
    var q = quoteObj || quotes[t];
    if (q && q.source === "finnhub_ws") return "逐笔";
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
    getFinnhubKey: getFinnhubKey, setFinnhubKey: setFinnhubKey, getWsState: getWsState,
    get: get, getFresh: getFresh, seedFromTencent: seedFromTencent, getExtended: getExtended, isPending: isPending, describe: describe, statusOf: statusOf, keyOf: keyOf,
    labelFor: labelFor, shortTagFor: shortTagFor,
    _parse: parseQuotes, _parseCnbc: parseCnbcQuotes, _parseExtended: parseCnbcExtended, _handleFinnhubTrades: handleFinnhubTrades
  };
})();
