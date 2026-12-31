/* 总览对比 / 我的持仓：打开页面时拉取腾讯证券公开行情（qt.gtimg.cn），失败时沿用 data/stocks.json 收盘快照
 * 解析方式与 search.js 一致：GBK 解码，~ 分隔字段；[2] 代码后缀 [3] 最新价 [4] 昨收 [30] 报价时间 [31] 涨跌额 [32] 涨跌幅 [35] 币种
 */
(function () {
  "use strict";
  var TIMEOUT_MS = 10000;
  var REFRESH_MS = 60000; // 停留在总览页时，距上次请求超过 60 秒再重新请求
  var quotes = {};   // ticker -> {price, pct, prevClose, time, currency, key} ；null = 已请求但无有效报价
  var inflight = null;
  var queuedTickers = [];
  var lastAt = 0;
  var lastError = "";   // 整批请求失败原因
  var attempted = false;

  function num(v) { var n = parseFloat(v); return isFinite(n) ? n : null; }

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

  function normQuoteTime(raw) {
    var s = String(raw || "").trim();
    // 腾讯 A 股时间常见为 14 位数字 YYYYMMDDHHmmss（如 20261229150003）
    var m14 = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(s);
    if (m14) return m14[1] + "-" + m14[2] + "-" + m14[3] + " " + m14[4] + ":" + m14[5] + ":" + m14[6];
    if (!/\d{4}[-/]\d{2}[-/]\d{2}/.test(s)) return ""; // 接口没给时间就不显示，不自行补
    return s.replace(/^(\d{4})\/(\d{2})\/(\d{2})/, "$1-$2-$3");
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
        time: time, currency: isCn ? "CNY" : (key.indexOf("hk") === 0 ? (f[75] || "HKD") : (key.indexOf("us") === 0 ? (f[35] || "") : ""))
      };
      tks.forEach(function (tk) { res[tk] = quoteObj; });
    });
    return res;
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

  function rerenderIfOverview() {
    var SD = window.StockDash;
    if (!SD || !SD.state) return;
    if (SD.state.tab === "overview") {
      if (typeof SD.refreshOverviewDom === "function") SD.refreshOverviewDom();
      else if (SD.render) SD.render();
    } else if (SD.state.tab === "today" && SD.render) {
      SD.render();
    } else if (SD.state.tab === "stocks" && typeof SD.refreshStockQuoteDom === "function") {
      // [FIX-B4] 个股研究页实时报价到达后仅局部刷新顶部报价、自选芯片与行情卡片，不整页重绘避免重载 K 线 / TradingView iframe
      SD.refreshStockQuoteDom();
    }
  }

  function request(tickers) {
    var keyToTickers = {}, keys = [];
    tickers.forEach(function (tk) {
      var k = keyOf(tk);
      if (!k) { quotes[tk] = null; return; }
      if (!keyToTickers[k]) { keyToTickers[k] = [tk]; keys.push(k); }
      else if (keyToTickers[k].indexOf(tk) < 0) { keyToTickers[k].push(tk); }
    });
    attempted = true;
    lastAt = Date.now();
    if (!keys.length) return Promise.resolve();
    inflight = fetchWithTimeout("https://qt.gtimg.cn/q=" + keys.join(",")).then(function (t) {
      var res = parseQuotes(t, keyToTickers);
      keys.forEach(function (k) {
        keyToTickers[k].forEach(function (tk) {
          if (res[tk]) quotes[tk] = res[tk];
          else if (!quotes[tk]) quotes[tk] = null;
        });
      });
      lastError = "";
    }, function (e) {
      lastError = (e && e.message) || "请求失败";
      // 保留之前已成功获取的实时价，仅对从未拿过报价的标的置 null
      keys.forEach(function (k) {
        keyToTickers[k].forEach(function (tk) {
          if (!quotes[tk]) quotes[tk] = null;
        });
      });
    }).then(function () {
      inflight = null;
      rerenderIfOverview();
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
    if (inflight) {
      tickers.forEach(function (t) {
        if (quotes[t] === undefined && queuedTickers.indexOf(t) < 0) queuedTickers.push(t);
      });
      return;
    }
    var missing = tickers.some(function (t) { return quotes[t] === undefined; });
    if (!attempted || missing || Date.now() - lastAt > REFRESH_MS) request(tickers);
  }

  // 手动强制刷新实时报价（绕过 60 秒节流；已有在途请求时等待完成后再发起全量强刷）
  function refresh(tickers) {
    tickers = (tickers || []).map(function (t) { return String(t || "").toUpperCase(); }).filter(Boolean);
    if (inflight) {
      return inflight.then(function () {
        return request(tickers);
      });
    }
    return request(tickers);
  }

  function get(ticker) {
    var q = quotes[String(ticker || "").toUpperCase()];
    return q || null;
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

  function labelFor(ticker) {
    var t = String(ticker || "").toUpperCase();
    if (/\.HK$/.test(t)) return "延迟报价（约15分）· 腾讯证券";
    if (/\.(SS|SZ|BJ)$/.test(t)) return "即时报价 · 腾讯证券";
    return "常规盘报价 · 腾讯证券";
  }

  function shortTagFor(ticker) {
    var t = String(ticker || "").toUpperCase();
    if (/\.HK$/.test(t)) return "延迟15分";
    if (/\.(SS|SZ|BJ)$/.test(t)) return "实时";
    return "常规盘";
  }

  // 返回某只股票在总览/持仓中的报价状态说明
  function describe(ticker, snapshotStock) {
    var q = get(ticker);
    if (q) return { kind: "live", label: labelFor(ticker), shortTag: shortTagFor(ticker), delayed: /\.HK$/i.test(String(ticker || "")), time: q.time };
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
    ensure: ensure, refresh: refresh, isLoading: isLoading, lastUpdatedAt: lastUpdatedAt,
    get: get, isPending: isPending, describe: describe, statusOf: statusOf, keyOf: keyOf,
    labelFor: labelFor, shortTagFor: shortTagFor, _parse: parseQuotes
  };
})();
