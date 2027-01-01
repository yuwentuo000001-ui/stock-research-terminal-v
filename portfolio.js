/* 持仓成本与浮盈亏管理（仅保存在本地 localStorage，按原币种分账，不编造汇率） */
(function () {
  "use strict";

  var STORE_KEY = "stockdash.portfolio.v1";
  var CUR_ORDER = { USD: 0, HKD: 1, KRW: 2, CNY: 3 };
  var CUR_LABEL = { USD: "美元 USD", HKD: "港元 HKD", KRW: "韩元 KRW", CNY: "人民币 CNY" };

  function esc(s) {
    return String(s === null || s === undefined ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function isNum(v) { return typeof v === "number" && isFinite(v); }
  function normTicker(t) {
    var s = String(t || "").trim().toUpperCase();
    if (!s || !/^[A-Z0-9][A-Z0-9.\-]{0,15}$/.test(s)) return "";
    var hk = /^0*(\d+)\.HK$/.exec(s);
    if (hk) {
      var digits = hk[1];
      while (digits.length < 4) digits = "0" + digits;
      return digits + ".HK";
    }
    return s;
  }
  function inferCurrency(ticker, cur) {
    if (cur) return String(cur).toUpperCase();
    var t = normTicker(ticker);
    if (/\.K[SQ]$/.test(t)) return "KRW";
    if (/\.HK$/.test(t)) return "HKD";
    if (/\.(SS|SZ|BJ)$/.test(t)) return "CNY";
    return "USD";
  }
  function s0market(tk) {
    var SD = window.StockDash;
    var s = SD && SD.findStock ? SD.findStock(tk) : null;
    if (!s && SD && SD.baseStockMap) s = SD.baseStockMap()[tk] || null;
    if (s && s.market) return String(s.market).toUpperCase();
    if (s && s.meta && s.meta.market) return String(s.meta.market).toUpperCase();
    return null;
  }
  function inferMarket(ticker) {
    var t = normTicker(ticker);
    if (/\.K[SQ]$/.test(t)) return "KR";
    if (/\.HK$/.test(t)) return "HK";
    if (/\.(SS|SZ|BJ)$/.test(t)) return "CN";
    return "US";
  }
  function curPrefix(cur) {
    return cur === "HKD" ? "HK$" : cur === "KRW" ? "₩" : cur === "CNY" ? "¥" : "$";
  }
  function fmtMoney(v, cur) {
    if (!isNum(v)) return "—";
    var abs = Math.abs(v);
    var body = cur === "KRW"
      ? Math.round(abs).toLocaleString("en-US")
      : abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return (v < 0 ? "−" : "") + curPrefix(cur) + body;
  }
  function fmtSignedMoney(v, cur) {
    if (!isNum(v)) return "—";
    var abs = Math.abs(v);
    var body = cur === "KRW"
      ? Math.round(abs).toLocaleString("en-US")
      : abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return (v > 0 ? "+" : v < 0 ? "−" : "") + curPrefix(cur) + body;
  }
  function fmtUnitPrice(v, cur) {
    if (!isNum(v)) return "—";
    if (cur === "KRW") return "₩" + Math.round(v).toLocaleString("en-US");
    var dec = Math.abs(v) < 1 ? 3 : 2;
    return curPrefix(cur) + v.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec });
  }
  function fmtPct(v) {
    if (!isNum(v)) return "—";
    return (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(2) + "%";
  }
  function fmtShares(v) {
    if (!isNum(v)) return "—";
    if (Math.abs(v - Math.round(v)) < 1e-6) return Math.round(v).toLocaleString("en-US");
    return Number(v.toFixed(4)).toLocaleString("en-US", { maximumFractionDigits: 4 });
  }
  function pctClass(v) { return !isNum(v) || v === 0 ? "" : v > 0 ? "up" : "down"; }

  function b64Encode(obj) {
    var bytes = new TextEncoder().encode(JSON.stringify(obj));
    var bin = "";
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  function b64Decode(str) {
    var clean = String(str || "").trim();
    if (!clean) throw new Error("empty");
    if (clean.charAt(0) === "{") return JSON.parse(clean);
    clean = clean.replace(/\s+/g, "");
    var bin = atob(clean);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder("utf-8").decode(bytes));
  }

  // ------------------------------------------------------------ storage
  var holdings = {};
  function sanitizeEntry(raw, fallbackTicker) {
    if (!raw || typeof raw !== "object") return null;
    var shares = Number(raw.shares);
    var avgCost = Number(raw.avgCost);
    if (!isNum(shares) || shares <= 0 || !isNum(avgCost) || avgCost <= 0 || !isFinite(shares * avgCost)) return null;
    var out = {
      shares: shares,
      avgCost: avgCost
    };
    if (typeof raw.note === "string" && raw.note.trim()) out.note = raw.note.trim().slice(0, 60);
    if (typeof raw.currency === "string" && raw.currency.trim()) out.currency = raw.currency.trim().toUpperCase();
    else if (fallbackTicker) out.currency = inferCurrency(fallbackTicker);
    if (typeof raw.name === "string" && raw.name.trim()) out.name = raw.name.trim().slice(0, 40);
    if (typeof raw.market === "string" && raw.market.trim()) out.market = raw.market.trim().toUpperCase();
    else if (fallbackTicker) out.market = inferMarket(fallbackTicker);
    return out;
  }

  function load() {
    holdings = {};
    try {
      var raw = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
      if (raw && typeof raw === "object") {
        Object.keys(raw).forEach(function (k) {
          var tk = normTicker(k);
          var clean = sanitizeEntry(raw[k], tk);
          if (tk && clean) holdings[tk] = clean;
        });
      }
    } catch (e) {}
  }

  // [FIX-H7] 原先 save() 吞掉 localStorage.setItem 异常且无返回值，导致存储禁用/满额时界面误报保存成功
  function save() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(holdings)); return true; } catch (e) { return false; }
  }
  load();

  function getAll() {
    var out = {};
    Object.keys(holdings).forEach(function (k) { out[k] = Object.assign({}, holdings[k]); });
    return out;
  }
  function get(ticker) {
    var tk = normTicker(ticker);
    return holdings[tk] ? Object.assign({}, holdings[tk]) : null;
  }
  function set(ticker, entry) {
    var tk = normTicker(ticker);
    var clean = sanitizeEntry(entry, tk);
    if (!tk || !clean) return false;
    var prev = holdings[tk];
    holdings[tk] = clean;
    if (!save()) {
      if (prev) holdings[tk] = prev; else delete holdings[tk];
      return false;
    }
    return true;
  }
  function remove(ticker) {
    var tk = normTicker(ticker);
    if (!holdings[tk]) return false;
    var prev = holdings[tk];
    delete holdings[tk];
    if (!save()) {
      holdings[tk] = prev;
      return false;
    }
    return true;
  }
  function clearAll() {
    var prev = holdings;
    holdings = {};
    if (!save()) {
      holdings = prev;
      return false;
    }
    return true;
  }
  function exportData() {
    var out = {};
    Object.keys(holdings).forEach(function (k) {
      var h = holdings[k];
      out[k] = { shares: h.shares, avgCost: h.avgCost };
      if (h.note) out[k].note = h.note;
      if (h.currency) out[k].currency = h.currency;
      if (h.name) out[k].name = h.name;
      if (h.market) out[k].market = h.market;
    });
    return out;
  }
  function importData(rawOrObj, mode) {
    var obj = rawOrObj;
    if (typeof rawOrObj === "string") {
      try { obj = b64Decode(rawOrObj); } catch (e) { return { ok: false, error: "持仓配置码格式无效，请确认完整复制。" }; }
    }
    if (!obj || typeof obj !== "object") return { ok: false, error: "持仓数据格式无效。" };
    // 支持纯持仓包 { v:1, p:{...} }、联合自选包 { v:2, p:{...} } 或直接 { NVDA: { shares, avgCost } }
    var map = (obj.p && typeof obj.p === "object") ? obj.p : (obj.portfolio && typeof obj.portfolio === "object") ? obj.portfolio : obj;
    var next = mode === "merge" ? getAll() : {};
    var count = 0;
    Object.keys(map).forEach(function (k) {
      if (k === "v" || k === "o" || k === "c") return;
      var tk = normTicker(k);
      var clean = sanitizeEntry(map[k], tk);
      if (tk && clean) { next[tk] = clean; count++; }
    });
    if (!count && mode !== "replace_empty") {
      return { ok: false, error: "未识别到有效的持仓记录（需包含大于 0 的持股数与成本价）。" };
    }
    var prev = holdings;
    holdings = next;
    if (!save()) {
      holdings = prev;
      return { ok: false, error: "保存失败：浏览器本地存储不可用或空间已满（例如无痕模式受限）。" };
    }
    return { ok: true, count: Object.keys(holdings).length };
  }

  // ------------------------------------------------------------ real market data resolution
  function resolveStockInfo(ticker, stockObj) {
    var tk = normTicker(ticker);
    var SD = window.StockDash;
    var s = stockObj || null;
    if (!s && SD && SD.findStock) s = SD.findStock(tk);
    if (!s && SD && SD.baseStockMap) s = SD.baseStockMap()[tk] || null;

    var h = holdings[tk] || {};
    var name = (s && s.name) || h.name || tk;
    var costCur = h.currency ? String(h.currency).toUpperCase() : null;
    var price = null, dayPct = null, quoteCur = null, currency = inferCurrency(tk, costCur || (s && s.currency)), loading = false, clickable = true;
    var heldQuote = false;

    if (s) {
      if (s.dynamic && window.StockDashHooks && window.StockDashHooks.getDynOverviewData) {
        var m = window.StockDashHooks.getDynOverviewData(s);
        price = isNum(m.price) ? m.price : null;
        dayPct = isNum(m.dayPct) ? m.dayPct : null;
        quoteCur = m.currency ? String(m.currency).toUpperCase() : null;
        loading = !!m.loading;
      } else {
        price = isNum(s.price) ? s.price : null;
        dayPct = isNum(s.dayPct) ? s.dayPct : null;
        quoteCur = s.currency ? String(s.currency).toUpperCase() : null;
      }
    }
    // 已持有但不在自选（也不在本地默认追踪数据）中的搜索股票：使用为其单独拉取的腾讯实时行情
    if (!(isNum(price) && price > 0) && window.StockDashHooks && window.StockDashHooks.getHeldQuote) {
      var hq = window.StockDashHooks.getHeldQuote(tk);
      if (hq) {
        heldQuote = true;
        if (isNum(hq.price) && hq.price > 0) price = hq.price;
        if (isNum(hq.pct)) dayPct = hq.pct;
        if (hq.currency) quoteCur = String(hq.currency).toUpperCase();
        loading = !!hq.loading;
        if ((!h.name || name === tk) && hq.name) name = hq.name;
      }
    }
    if (quoteCur && costCur && quoteCur !== costCur) {
      // 双柜台等场景行情币种与录入成本币种不一致：拒绝混币直接相减
      price = null;
      dayPct = null;
    } else if (quoteCur) {
      currency = inferCurrency(tk, quoteCur);
    }
    // 即时报价（腾讯证券）：拿到且通过校验则覆盖价格与日涨跌；否则沿用上面的价格并标明来源
    var quote = null;
    var lqAccepted = null;
    var LQ = window.StockLiveQuotes;
    if (LQ) {
      var lq = LQ.get(tk);
      var baseStock = (s && !s.dynamic) ? s : (SD && SD.baseStockMap ? SD.baseStockMap()[tk] || null : null);
      if (lq) {
        var curOk = !lq.currency || !currency || lq.currency === currency;
        var validOk = baseStock && SD && typeof SD.validateLiveQuote === "function"
          ? SD.validateLiveQuote(lq, baseStock).ok
          : curOk;
        if (curOk && validOk) {
          lqAccepted = lq;
          price = lq.price;
          dayPct = lq.pct;
          var lqLabel = typeof LQ.labelFor === "function" ? LQ.labelFor(tk, lq) : "即时报价 · 腾讯证券";
          quote = { kind: "live", label: lqLabel, time: lq.time };
        }
      }
      if (!quote) {
        var fallbackLabel = typeof LQ.labelFor === "function" ? LQ.labelFor(tk) : "即时报价 · 腾讯证券";
        if (heldQuote && isNum(price) && price > 0) {
          quote = { kind: "live", label: fallbackLabel, time: "" };
        } else if (s && s.dynamic && isNum(price) && price > 0) {
          quote = { kind: "live", label: fallbackLabel, time: "" };
        } else {
          var d = LQ.describe(tk, baseStock);
          quote = { kind: d.kind, label: d.label, time: d.time || "", why: d.why || "", pending: !!d.pending };
          if (!baseStock && !(isNum(price) && price > 0)) quote.label = "暂无行情";
          else if (!baseStock) quote.label = "行情来源：腾讯证券";
        }
      }
      if (quote && typeof LQ.getExtended === "function") {
        quote.ext = LQ.getExtended(tk);
        quote.currency = currency;
      }
    }
    var liveChange = null, livePrevClose = null;
    if (lqAccepted) {
      if (isNum(lqAccepted.change)) liveChange = lqAccepted.change;
      if (isNum(lqAccepted.prevClose) && lqAccepted.prevClose > 0) livePrevClose = lqAccepted.prevClose;
    }
    return { ticker: tk, name: name, price: price, dayPct: dayPct, liveChange: liveChange, livePrevClose: livePrevClose, currency: currency, loading: loading, clickable: clickable, heldQuote: heldQuote, quote: quote };
  }

  function computePosition(ticker, h, stockObj) {
    var info = resolveStockInfo(ticker, stockObj);
    var costVal = h.shares * h.avgCost;
    var hasPrice = isNum(info.price) && info.price > 0;
    var mktVal = hasPrice ? h.shares * info.price : null;
    var pnl = isNum(mktVal) ? mktVal - costVal : null;
    var pnlPct = isNum(pnl) && costVal > 0 ? (pnl / costVal) * 100 : null;
    var dayPnl = null;
    if (hasPrice && isNum(info.liveChange)) {
      dayPnl = info.liveChange * h.shares;
    } else if (hasPrice && isNum(info.livePrevClose) && info.livePrevClose > 0) {
      dayPnl = (info.price - info.livePrevClose) * h.shares;
    } else if (hasPrice && isNum(info.dayPct) && (1 + info.dayPct / 100) > 0) {
      var prev = info.price / (1 + info.dayPct / 100);
      dayPnl = (info.price - prev) * h.shares;
    }
    return {
      ticker: info.ticker,
      name: info.name,
      currency: info.currency,
      shares: h.shares,
      avgCost: h.avgCost,
      note: h.note || "",
      price: hasPrice ? info.price : null,
      dayPct: info.dayPct,
      loading: info.loading,
      clickable: info.clickable,
      quote: info.quote || null,
      costVal: costVal,
      mktVal: mktVal,
      pnl: pnl,
      pnlPct: pnlPct,
      dayPnl: dayPnl,
      weight: null
    };
  }

  function computeGroups() {
    var keys = Object.keys(holdings);
    var byCur = {};
    keys.forEach(function (tk) {
      var pos = computePosition(tk, holdings[tk]);
      if (!byCur[pos.currency]) {
        byCur[pos.currency] = {
          currency: pos.currency,
          label: CUR_LABEL[pos.currency] || pos.currency,
          items: [],
          totalCost: 0,
          pricedCost: 0,
          unpricedCount: 0,
          totalMkt: 0,
          hasAllPrices: true,
          hasAnyPrice: false,
          totalDayPnl: 0,
          hasDayPnl: false
        };
      }
      var g = byCur[pos.currency];
      g.items.push(pos);
      g.totalCost += pos.costVal;
      if (isNum(pos.mktVal)) {
        g.totalMkt += pos.mktVal;
        g.pricedCost += pos.costVal;
        g.hasAnyPrice = true;
      } else {
        g.hasAllPrices = false;
        g.unpricedCount++;
      }
      if (isNum(pos.dayPnl)) {
        g.totalDayPnl += pos.dayPnl;
        g.hasDayPnl = true;
      }
    });

    var groups = Object.keys(byCur).sort(function (a, b) {
      var oa = a in CUR_ORDER ? CUR_ORDER[a] : 99;
      var ob = b in CUR_ORDER ? CUR_ORDER[b] : 99;
      return oa !== ob ? oa - ob : a.localeCompare(b);
    }).map(function (c) {
      var g = byCur[c];
      g.items.sort(function (a, b) {
        var va = isNum(a.mktVal) ? a.mktVal : a.costVal;
        var vb = isNum(b.mktVal) ? b.mktVal : b.costVal;
        return vb - va;
      });
      // 仓位占比只在已获行情的持仓之间按市值计算（合计 100%）；暂缺行情的持仓显示 —
      g.items.forEach(function (it) {
        if (g.totalMkt > 0 && isNum(it.mktVal)) it.weight = (it.mktVal / g.totalMkt) * 100;
        else it.weight = null;
      });
      // 浮盈亏只比较「已获行情持仓的市值」与「这些持仓的成本」，绝不把缺行情持仓当作 0 市值
      g.totalPnl = g.hasAnyPrice ? (g.totalMkt - g.pricedCost) : null;
      g.totalPnlPct = isNum(g.totalPnl) && g.pricedCost > 0 ? (g.totalPnl / g.pricedCost) * 100 : null;
      return g;
    });
    return groups;
  }

  // ------------------------------------------------------------ rendering: overview panel
  function pfQuoteHtml(q) {
    if (!q) return "";
    var cls = q.kind === "live" ? "lq-tag lq-live" : "lq-tag lq-snap";
    var h = '<div class="lq-sub"><span class="' + cls + '">' + esc(q.label) + "</span>";
    if (q.time) h += '<span class="lq-time">' + (q.kind === "live" ? "报价时间 " : "") + esc(q.time) + (q.kind === "live" ? "" : " 收盘") + "</span>";
    if (q.kind !== "live" && q.why) h += '<span class="lq-why">' + esc(q.why) + "，沿用快照</span>";
    else if (q.pending) h += '<span class="lq-why">即时报价获取中…</span>';
    if (q.ext && isNum(q.ext.price)) {
      var extBadge = q.ext.type === "POST_MKT" ? "lq-ext-badge lq-ext-post" : "lq-ext-badge lq-ext-pre";
      var extMeta = (q.ext.time ? q.ext.time + " · " : "") + (q.ext.source || "CNBC");
      h += '<div class="lq-ext"><span class="' + extBadge + '">' + esc(q.ext.label || "盘前") + "</span>" +
        '<span class="lq-ext-px">' + esc(fmtUnitPrice(q.ext.price, q.currency || "USD")) + "</span>" +
        (isNum(q.ext.pct) ? '<span class="lq-ext-pct ' + esc(pctClass(q.ext.pct)) + '">' + esc(fmtPct(q.ext.pct)) + "</span>" : "") +
        '<span class="lq-ext-meta">' + esc(extMeta) + "</span></div>";
    }
    return h + "</div>";
  }
  function pfQuoteSummary(groups) {
    if (!window.StockLiveQuotes) return "";
    var live = 0, snap = [], pend = 0, total = 0;
    groups.forEach(function (g) {
      g.items.forEach(function (it) {
        total++;
        if (it.quote && it.quote.kind === "live") live++;
        else if (it.quote && it.quote.pending) pend++;
        else snap.push(it.ticker);
      });
    });
    if (!total) return "";
    var txt = "持仓计价：" + live + " 只按实时/公开行情（美股优先 CNBC 实时源、腾讯兜底；A股腾讯实时；港股约延迟15分钟；美股盘前/盘后另附参考，主盈亏按常规盘计算）";
    if (snap.length) txt += "；" + snap.length + " 只按收盘快照：" + esc(snap.join("、"));
    if (pend) txt += "；" + pend + " 只报价获取中，暂按收盘快照";
    return '<div class="lq-status lq-pf-status" id="lq-pf-status">' + txt + "。市值与浮盈亏按各自标注的价格计算。</div>";
  }

  function renderOverviewPanel() {
    var groups = computeGroups();
    var count = Object.keys(holdings).length;
    var h = '<section class="card pf-panel" id="pf-panel">' +
      '<div class="pf-head">' +
        '<div class="pf-title-wrap">' +
          '<h3 class="pf-title">我的持仓' + (count ? ' <span class="pf-count">' + count + ' 只</span>' : "") + "</h3>" +
          '<span class="muted small">仅保存在本地设备 · 按原币种独立统计（不折算汇率）</span>' +
        "</div>" +
        '<div class="pf-actions">' +
          '<button type="button" class="btn btn-primary" data-pf-add="">+ 录入持仓</button>' +
          '<button type="button" class="btn" data-pf-sync="">导入 / 导出</button>' +
        "</div>" +
      "</div>";

    if (!count) {
      h += '<div class="pf-empty">点击「+ 录入持仓」填写持股数与成本价，仅保存在本地设备，自动计算浮盈亏与仓位占比。</div></section>';
      return h;
    }

    // Currency summary cards
    h += '<div class="pf-sum-grid">';
    groups.forEach(function (g) {
      var cur = g.currency;
      h += '<div class="pf-sum-card" data-pf-cur="' + esc(cur) + '">' +
        '<div class="pf-sum-top"><span class="pf-cur-badge">' + esc(g.label) + '</span><span class="muted small">' + g.items.length + " 只持仓</span></div>" +
        '<div class="pf-sum-main">' +
          '<div class="pf-sum-k">总市值</div>' +
          '<div class="pf-sum-v">' + (g.hasAnyPrice ? esc(fmtMoney(g.totalMkt, cur)) : "—") + "</div>" +
        "</div>" +
        '<div class="pf-sum-metrics">' +
          '<div><span class="pf-mk">投入成本</span><span class="pf-mv">' + esc(fmtMoney(g.totalCost, cur)) + "</span></div>" +
          (!g.hasAllPrices && g.hasAnyPrice ? '<div><span class="pf-mk">已获行情持仓成本</span><span class="pf-mv">' + esc(fmtMoney(g.pricedCost, cur)) + "</span></div>" : "") +
          '<div><span class="pf-mk">累计浮盈亏</span><span class="pf-mv ' + pctClass(g.totalPnl) + '">' +
            (isNum(g.totalPnl) ? esc(fmtSignedMoney(g.totalPnl, cur)) + " (" + esc(fmtPct(g.totalPnlPct)) + ")" : "—") +
          "</span></div>" +
          '<div><span class="pf-mk">当日盈亏</span><span class="pf-mv ' + pctClass(g.hasDayPnl ? g.totalDayPnl : null) + '">' +
            (g.hasDayPnl ? esc(fmtSignedMoney(g.totalDayPnl, cur)) : "—") +
          "</span></div>" +
        "</div>" +
        (!g.hasAllPrices ? '<div class="pf-sum-note muted small">注：含 ' + g.unpricedCount + ' 只暂缺行情持仓，总市值与浮盈亏仅统计已获行情持仓' +
          (g.hasAnyPrice ? "（浮盈亏 = 已获行情持仓市值 − 已获行情持仓成本）" : "") + '；暂缺行情持仓的仓位占比显示 —。</div>' : "") +
      "</div>";
    });
    h += "</div>";
    h += pfQuoteSummary(groups);

    // Holdings per currency group (desktop table + mobile cards)
    groups.forEach(function (g) {
      var cur = g.currency;
      if (groups.length > 1) {
        h += '<div class="pf-group-label">' + esc(g.label) + " 明细</div>";
      }
      // Desktop table
      h += '<div class="table-wrap pf-table-wrap"><table class="pf-table"><thead><tr>' +
        "<th>股票</th><th>持股数</th><th>成本价</th><th>最新价</th><th>持仓市值</th><th>累计浮盈亏</th><th>仓位占比</th><th>操作</th>" +
        "</tr></thead><tbody>";
      g.items.forEach(function (it) {
        var wPct = isNum(it.weight) ? it.weight.toFixed(1) + "%" : "—";
        var wBar = isNum(it.weight) ? Math.max(2, Math.min(100, it.weight)).toFixed(1) : "0";
        var nameCell = (it.clickable
          ? '<button type="button" class="pf-link" data-pf-open="' + esc(it.ticker) + '">' + esc(it.name) + "</button>"
          : '<span>' + esc(it.name) + "</span>") +
          ' <span class="muted small">' + esc(it.ticker) + "</span>" +
          (it.note ? '<div class="muted small pf-note-line">' + esc(it.note) + "</div>" : "");
        h += "<tr>" +
          "<td>" + nameCell + "</td>" +
          "<td>" + esc(fmtShares(it.shares)) + "</td>" +
          "<td>" + esc(fmtUnitPrice(it.avgCost, cur)) + "</td>" +
          "<td>" + (it.loading && !isNum(it.price) ? '<span class="muted">加载中…</span>' : esc(fmtUnitPrice(it.price, cur))) + pfQuoteHtml(it.quote) + "</td>" +
          "<td>" + esc(fmtMoney(it.mktVal, cur)) + "</td>" +
          '<td class="' + pctClass(it.pnl) + '">' + (isNum(it.pnl) ? esc(fmtSignedMoney(it.pnl, cur)) + '<div class="small">' + esc(fmtPct(it.pnlPct)) + "</div>" : "—") + "</td>" +
          '<td><div class="pf-weight"><span>' + wPct + '</span><div class="pf-bar"><i style="width:' + wBar + '%"></i></div></div></td>' +
          '<td><div class="pf-ops">' +
            '<button type="button" class="btn pf-btn-sm" data-pf-edit="' + esc(it.ticker) + '">编辑</button>' +
            '<button type="button" class="btn pf-btn-sm pf-btn-del" data-pf-del="' + esc(it.ticker) + '">清除</button>' +
          "</div></td></tr>";
      });
      h += "</tbody></table></div>";

      // Mobile cards
      h += '<div class="pf-cards">';
      g.items.forEach(function (it) {
        var wPct = isNum(it.weight) ? it.weight.toFixed(1) + "%" : "—";
        var wBar = isNum(it.weight) ? Math.max(2, Math.min(100, it.weight)).toFixed(1) : "0";
        h += '<div class="pf-card" data-pf-item="' + esc(it.ticker) + '">' +
          '<div class="pf-card-top">' +
            '<div class="pf-card-name">' +
              (it.clickable
                ? '<button type="button" class="pf-link" data-pf-open="' + esc(it.ticker) + '">' + esc(it.name) + "</button>"
                : '<b>' + esc(it.name) + "</b>") +
              ' <span class="muted small">' + esc(it.ticker) + "</span>" +
            "</div>" +
            '<div class="pf-card-pnl ' + pctClass(it.pnl) + '">' +
              (isNum(it.pnl) ? esc(fmtSignedMoney(it.pnl, cur)) + " <span>" + esc(fmtPct(it.pnlPct)) + "</span>" : "—") +
            "</div>" +
          "</div>" +
          (it.note ? '<div class="muted small pf-note-line">' + esc(it.note) + "</div>" : "") +
          '<div class="pf-card-grid">' +
            '<div><span>持股</span><b>' + esc(fmtShares(it.shares)) + " 股</b></div>" +
            '<div><span>成本</span><b>' + esc(fmtUnitPrice(it.avgCost, cur)) + "</b></div>" +
            '<div class="pf-latest"><div class="pf-latest-line"><span>最新</span><b>' + (it.loading && !isNum(it.price) ? "加载中…" : esc(fmtUnitPrice(it.price, cur))) + "</b></div>" + pfQuoteHtml(it.quote) + "</div>" +
            '<div><span>市值</span><b>' + esc(fmtMoney(it.mktVal, cur)) + "</b></div>" +
          "</div>" +
          '<div class="pf-card-foot">' +
            '<div class="pf-weight"><span>占比 ' + wPct + '</span><div class="pf-bar"><i style="width:' + wBar + '%"></i></div></div>' +
            '<div class="pf-ops">' +
              '<button type="button" class="btn pf-btn-sm" data-pf-edit="' + esc(it.ticker) + '">编辑</button>' +
              '<button type="button" class="btn pf-btn-sm pf-btn-del" data-pf-del="' + esc(it.ticker) + '">清除</button>' +
            "</div>" +
          "</div>" +
        "</div>";
      });
      h += "</div>";
    });

    h += "</section>";
    return h;
  }

  // ------------------------------------------------------------ rendering: individual stock page
  function renderStockActionBtn(s) {
    if (!s || !s.ticker) return "";
    var tk = normTicker(s.ticker);
    if (holdings[tk]) return ""; // 已持仓时在下方展示完整持仓条
    return '<button type="button" class="btn" data-pf-edit="' + esc(tk) + '">+ 记持仓</button>';
  }

  function renderStockStrip(s) {
    if (!s || !s.ticker) return "";
    var tk = normTicker(s.ticker);
    var h = holdings[tk];
    if (!h) return "";
    var pos = computePosition(tk, h, s);
    var cur = pos.currency;
    return '<div class="pf-strip" id="pf-stock-strip" data-pf-ticker="' + esc(tk) + '">' +
      '<span class="pf-strip-tag">我的持仓</span>' +
      '<div class="pf-strip-items">' +
        '<span>持股 <b>' + esc(fmtShares(pos.shares)) + '</b> 股</span>' +
        '<span>成本 <b>' + esc(fmtUnitPrice(pos.avgCost, cur)) + "</b></span>" +
        (isNum(pos.mktVal) ? '<span>市值 <b>' + esc(fmtMoney(pos.mktVal, cur)) + "</b></span>" : "") +
        (isNum(pos.pnl)
          ? '<span>浮盈亏 <b class="' + pctClass(pos.pnl) + '">' + esc(fmtSignedMoney(pos.pnl, cur)) + " (" + esc(fmtPct(pos.pnlPct)) + ")</b></span>"
          : '<span class="muted">等待行情计算盈亏</span>') +
        (pos.note ? '<span class="muted small">备注：' + esc(pos.note) + "</span>" : "") +
      "</div>" +
      '<button type="button" class="btn pf-btn-sm pf-strip-edit" data-pf-edit="' + esc(tk) + '">编辑</button>' +
    "</div>";
  }

  // ------------------------------------------------------------ modals
  var modalEl = null;
  var modalMode = "edit"; // "edit" | "sync"
  var modalTicker = "";
  var modalMsg = { text: "", kind: "" };

  function candidateStocks(preselect) {
    var SD = window.StockDash;
    var list = [], seen = {};
    function pushItem(tk, name, cur) {
      var u = normTicker(tk);
      if (!u || seen[u]) return;
      seen[u] = true;
      list.push({ ticker: u, name: name || u, currency: inferCurrency(u, cur) });
    }
    if (SD && SD.state && Array.isArray(SD.state.stocks)) {
      SD.state.stocks.forEach(function (s) { pushItem(s.ticker, s.name, s.currency); });
    }
    if (SD && SD.baseStockMap) {
      var bm = SD.baseStockMap();
      Object.keys(bm).forEach(function (k) { pushItem(k, bm[k].name, bm[k].currency); });
    }
    Object.keys(holdings).forEach(function (k) { pushItem(k, holdings[k].name, holdings[k].currency); });
    if (preselect) {
      var info = resolveStockInfo(preselect);
      pushItem(info.ticker, info.name, info.currency);
    }
    return list;
  }

  function ensureModal() {
    if (modalEl) return modalEl;
    modalEl = document.createElement("div");
    modalEl.className = "earn-modal pf-modal";
    modalEl.id = "pf-modal";
    modalEl.hidden = true;
    document.body.appendChild(modalEl);

    modalEl.addEventListener("click", function (e) {
      if (e.target.hasAttribute("data-pf-close") || e.target.closest("[data-pf-close]")) {
        closeModal(); return;
      }
      if (e.target.closest("[data-pf-clear-one]")) {
        var sel = modalEl.querySelector("#pf-sel-ticker");
        var tk = normTicker(sel ? sel.value : modalTicker);
        if (tk && holdings[tk] && !window.confirm("确定清除 " + tk + " 的持仓记录吗？此操作仅影响本地持仓，不影响自选股。")) return;
        if (tk && holdings[tk]) {
          remove(tk);
          closeModal();
          if (window.StockDash && window.StockDash.render) window.StockDash.render();
        }
        return;
      }
      if (e.target.closest("[data-pf-copy-code]")) {
        var code = b64Encode({ v: 1, p: exportData() });
        var out = modalEl.querySelector("#pf-export-out");
        if (out) { out.value = code; out.hidden = false; }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(code).then(function () {
            modalMsg = { text: "已复制持仓配置码（" + Object.keys(holdings).length + " 只持仓）。", kind: "ok" };
            renderModal(code);
          }, function () {
            modalMsg = { text: "已生成持仓配置码，请手动复制下方内容。", kind: "ok" };
            renderModal(code);
          });
        } else {
          modalMsg = { text: "已生成持仓配置码，请手动复制下方内容。", kind: "ok" };
          renderModal(code);
        }
        return;
      }
      if (e.target.closest("[data-pf-import-apply]")) {
        var inp = modalEl.querySelector("#pf-import-in");
        if (!inp || !String(inp.value || "").trim()) {
          modalMsg = { text: "请先粘贴持仓配置码。", kind: "err" };
          renderModal();
          return;
        }
        if (!window.confirm("确定导入配置码并覆盖当前全部持仓吗？")) return;
        var res = importData(inp ? inp.value : "", "replace");
        if (res.ok) {
          modalMsg = { text: "导入成功，当前共 " + res.count + " 只持仓。", kind: "ok" };
          if (window.StockDash && window.StockDash.render) window.StockDash.render();
          renderModal();
        } else {
          modalMsg = { text: res.error, kind: "err" };
          renderModal();
        }
        return;
      }
    });

    modalEl.addEventListener("change", function (e) {
      if (e.target && e.target.id === "pf-sel-ticker") {
        modalTicker = normTicker(e.target.value);
        modalMsg = { text: "", kind: "" };
        renderModal();
      }
    });

    modalEl.addEventListener("input", function (e) {
      if (e.target && (e.target.id === "pf-in-shares" || e.target.id === "pf-in-cost")) {
        updateModalPreview();
      }
    });

    modalEl.addEventListener("submit", function (e) {
      if (e.target && e.target.id === "pf-form") {
        e.preventDefault();
        var tk = normTicker((modalEl.querySelector("#pf-sel-ticker") || {}).value || modalTicker);
        var shares = Number((modalEl.querySelector("#pf-in-shares") || {}).value);
        var avgCost = Number((modalEl.querySelector("#pf-in-cost") || {}).value);
        var note = String((modalEl.querySelector("#pf-in-note") || {}).value || "").trim();
        if (!tk) { setModalMsg("请选择股票。", "err"); return; }
        if (!isNum(shares) || shares <= 0) { setModalMsg("持股数量必须大于 0。", "err"); return; }
        if (!isNum(avgCost) || avgCost <= 0) { setModalMsg("成本价必须大于 0。", "err"); return; }
        var info = resolveStockInfo(tk);
        var prevH = holdings[tk] || {};
        var mkt = (s0market(tk)) || prevH.market || inferMarket(tk);
        // [FIX-H7] 校验 localStorage 持久化结果，写入失败时明确报错而非关闭弹窗误报成功
        if (!set(tk, { shares: shares, avgCost: avgCost, note: note, currency: info.currency, name: info.name, market: mkt })) {
          setModalMsg("保存失败：浏览器本地存储不可用或空间已满（例如无痕模式受限）。", "err");
          return;
        }
        closeModal();
        if (window.StockDash && window.StockDash.render) window.StockDash.render();
      }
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

  function setModalMsg(text, kind) {
    modalMsg = { text: text || "", kind: kind || "" };
    if (!modalEl) return;
    var el = modalEl.querySelector("#pf-msg");
    if (!el) { renderModal(); return; }
    el.className = "wl-msg " + (kind === "err" ? "is-err" : "is-ok");
    el.textContent = modalMsg.text;
    el.hidden = !modalMsg.text;
  }

  function updateModalPreview() {
    if (!modalEl || modalMode !== "edit") return;
    var pv = modalEl.querySelector("#pf-preview");
    if (!pv) return;
    var tk = normTicker((modalEl.querySelector("#pf-sel-ticker") || {}).value || modalTicker);
    var shares = Number((modalEl.querySelector("#pf-in-shares") || {}).value);
    var avgCost = Number((modalEl.querySelector("#pf-in-cost") || {}).value);
    var info = resolveStockInfo(tk);
    var cur = info.currency;
    if (!isNum(shares) || shares <= 0 || !isNum(avgCost) || avgCost <= 0) {
      pv.innerHTML = '<span class="muted small">填写持股数与成本价后，自动预览投入成本与浮盈亏。</span>';
      return;
    }
    var cost = shares * avgCost;
    var html = '<span>投入成本 <b>' + esc(fmtMoney(cost, cur)) + "</b></span>";
    if (isNum(info.price)) {
      var mkt = shares * info.price;
      var pnl = mkt - cost;
      var pct = cost > 0 ? (pnl / cost) * 100 : null;
      html += ' · <span>当前市值 <b>' + esc(fmtMoney(mkt, cur)) + "</b></span>" +
        ' · <span>预计浮盈亏 <b class="' + pctClass(pnl) + '">' + esc(fmtSignedMoney(pnl, cur)) + " (" + esc(fmtPct(pct)) + ")</b></span>";
    }
    pv.innerHTML = html;
  }

  function renderModal(exportedCode) {
    var m = ensureModal();
    // [FIX-H6] 原先拼出 "wl-msg ok/err" 与 "wl-code"，但 styles.css 定义的是 ".wl-msg.is-ok/.is-err" 与 ".wl-code-out/.wl-import-ta"，导致提示与文本框样式失效
    var msgCls = modalMsg.kind === "err" ? "is-err" : "is-ok";
    var msgHtml = '<div id="pf-msg" class="wl-msg ' + msgCls + '" role="status"' + (modalMsg.text ? "" : " hidden") + ">" + esc(modalMsg.text) + "</div>";

    if (modalMode === "sync") {
      var count = Object.keys(holdings).length;
      m.innerHTML = '<div class="em-backdrop" data-pf-close="1"></div>' +
        '<div class="em-dialog wl-dialog pf-dialog" role="dialog" aria-modal="true" aria-label="持仓导入 / 导出">' +
          '<div class="em-head">' +
            '<div><h3>持仓导入 / 导出</h3><div class="muted small">跨设备同步或本地备份（共 ' + count + " 只持仓）</div></div>" +
            '<button type="button" class="em-close" data-pf-close="1" aria-label="关闭">✕</button>' +
          "</div>" +
          '<div class="em-body wl-body">' +
            msgHtml +
            '<div class="wl-sync">' +
              '<div class="wl-sync-row"><button type="button" class="btn" data-pf-copy-code="1">导出并复制持仓码</button></div>' +
              '<textarea id="pf-export-out" class="wl-code-out" rows="3" readonly' + (exportedCode ? "" : " hidden") + ">" + esc(exportedCode || "") + "</textarea>" +
              '<div class="wl-sync-row" style="margin-top:10px">' +
                '<textarea id="pf-import-in" class="wl-import-ta" rows="3" placeholder="在此粘贴持仓配置码（或自选+持仓配置码）…"></textarea>' +
                '<button type="button" class="btn" data-pf-import-apply="1">应用导入</button>' +
              "</div>" +
            "</div>" +
          "</div>" +
        "</div>";
      return;
    }

    var cands = candidateStocks(modalTicker);
    if (!modalTicker && cands.length) modalTicker = cands[0].ticker;
    var existing = holdings[modalTicker] || null;
    var info = resolveStockInfo(modalTicker);
    var cur = info.currency;
    var optsHtml = cands.map(function (c) {
      var heldMark = holdings[c.ticker] ? "（已持仓）" : "";
      return '<option value="' + esc(c.ticker) + '"' + (c.ticker === modalTicker ? " selected" : "") + ">" +
        esc(c.name) + " · " + esc(c.ticker) + " [" + esc(c.currency) + "]" + heldMark + "</option>";
    }).join("");

    m.innerHTML = '<div class="em-backdrop" data-pf-close="1"></div>' +
      '<div class="em-dialog wl-dialog pf-dialog" role="dialog" aria-modal="true" aria-label="持仓管理">' +
        '<div class="em-head">' +
          '<div><h3>' + (existing ? "编辑持仓" : "录入持仓") + '</h3><div class="muted small">仅保存在当前浏览器本地 · 最新价：' + (isNum(info.price) ? esc(fmtUnitPrice(info.price, cur)) : "待加载") + "</div></div>" +
          '<button type="button" class="em-close" data-pf-close="1" aria-label="关闭">✕</button>' +
        "</div>" +
        '<form id="pf-form" class="em-body pf-form">' +
          msgHtml +
          '<label class="pf-field"><span>选择股票</span><select id="pf-sel-ticker" class="pf-input">' + optsHtml + "</select></label>" +
          '<div class="pf-field-row">' +
            '<label class="pf-field"><span>持股数量（股）</span><input id="pf-in-shares" class="pf-input" type="number" step="any" min="0" required placeholder="例如 100" value="' + (existing ? esc(existing.shares) : "") + '"></label>' +
            '<label class="pf-field"><span>平均成本价（' + esc(curPrefix(cur)) + " " + esc(cur) + '）</span><input id="pf-in-cost" class="pf-input" type="number" step="any" min="0" required placeholder="例如 120" value="' + (existing ? esc(existing.avgCost) : "") + '"></label>' +
          "</div>" +
          '<label class="pf-field"><span>备注（可选）</span><input id="pf-in-note" class="pf-input" type="text" maxlength="60" placeholder="例如：核心底仓 / 定投" value="' + (existing && existing.note ? esc(existing.note) : "") + '"></label>' +
          '<div id="pf-preview" class="pf-preview"></div>' +
          '<div class="pf-form-foot">' +
            (existing ? '<button type="button" class="btn pf-btn-del" data-pf-clear-one="1">清除该持仓</button>' : '<span></span>') +
            '<div class="pf-form-right">' +
              '<button type="button" class="btn" data-pf-close="1">取消</button>' +
              '<button type="submit" class="btn btn-primary">保存持仓</button>' +
            "</div>" +
          "</div>" +
        "</form>" +
      "</div>";
    updateModalPreview();
  }

  var pfLastFocus = null;
  function openEditModal(ticker) {
    pfLastFocus = document.activeElement;
    modalMode = "edit";
    modalTicker = normTicker(ticker);
    modalMsg = { text: "", kind: "" };
    renderModal();
    modalEl.hidden = false;
    document.documentElement.classList.add("earn-lock");
    var inp = modalEl.querySelector("#pf-in-shares") || modalEl.querySelector(".em-close");
    if (inp) setTimeout(function () { inp.focus(); }, 20);
  }

  function openSyncModal() {
    pfLastFocus = document.activeElement;
    modalMode = "sync";
    modalMsg = { text: "", kind: "" };
    renderModal();
    modalEl.hidden = false;
    document.documentElement.classList.add("earn-lock");
    var cls = modalEl.querySelector(".em-close");
    if (cls) setTimeout(function () { cls.focus(); }, 20);
  }

  function closeModal() {
    if (!modalEl || modalEl.hidden) return;
    modalEl.hidden = true;
    if (!document.querySelector(".earn-modal:not([hidden])")) document.documentElement.classList.remove("earn-lock");
    if (pfLastFocus && pfLastFocus.focus) try { pfLastFocus.focus({ preventScroll: true }); } catch (e) {}
    pfLastFocus = null;
  }

  // Global delegated click bindings (safe across re-renders)
  document.addEventListener("click", function (e) {
    var addBtn = e.target.closest("[data-pf-add]");
    if (addBtn) {
      e.stopPropagation();
      openEditModal(addBtn.getAttribute("data-pf-add") || "");
      return;
    }
    var editBtn = e.target.closest("[data-pf-edit]");
    if (editBtn) {
      e.stopPropagation();
      openEditModal(editBtn.getAttribute("data-pf-edit") || "");
      return;
    }
    var delBtn = e.target.closest("[data-pf-del]");
    if (delBtn) {
      e.stopPropagation();
      var tk = delBtn.getAttribute("data-pf-del");
      if (tk && holdings[normTicker(tk)] && !window.confirm("确定清除 " + normTicker(tk) + " 的持仓记录吗？此操作仅影响本地持仓，不影响自选股。")) return;
      if (tk && remove(tk)) {
        if (window.StockDash && window.StockDash.render) window.StockDash.render();
      }
      return;
    }
    var openBtn = e.target.closest("[data-pf-open]");
    if (openBtn) {
      e.stopPropagation();
      var otk = normTicker(openBtn.getAttribute("data-pf-open"));
      var SD = window.StockDash;
      if (!otk || !SD) return;
      var inList = SD.findStock && SD.findStock(otk);
      if (inList && !inList.preview) {
        if (SD.openStock) SD.openStock(otk);
        else { SD.state.view = otk; SD.render(); }
      } else if (window.StockDashHooks && window.StockDashHooks.openPreview) {
        var hh = holdings[otk] || {};
        window.StockDashHooks.openPreview(otk, hh.name || (openBtn.textContent || "").trim());
      }
      window.scrollTo({ top: 0, behavior: "auto" });
      return;
    }
    var syncBtn = e.target.closest("[data-pf-sync]");
    if (syncBtn) {
      e.stopPropagation();
      openSyncModal();
      return;
    }
  });

  // 已持有、但不在当前自选股且不属于本地默认追踪股票的代码（需要单独拉取实时行情）
  function heldNeedingQuotes() {
    var SD = window.StockDash;
    var baseMap = SD && SD.baseStockMap ? SD.baseStockMap() : {};
    var out = [];
    Object.keys(holdings).forEach(function (tk) {
      if (baseMap[tk]) return;
      if (SD && SD.findStock && SD.findStock(tk) && SD.findStock(tk).dynamic && SD.watchlist && SD.watchlist.isInWatchlist && SD.watchlist.isInWatchlist(tk)) return;
      var h = holdings[tk];
      var market = h.market || inferMarket(tk);
      if (market !== "US" && market !== "HK" && market !== "CN") return;
      out.push({ ticker: tk, market: market, name: h.name || "", currency: h.currency || inferCurrency(tk) });
    });
    return out;
  }

  window.StockPortfolio = {
    heldNeedingQuotes: heldNeedingQuotes,
    getAll: getAll,
    get: get,
    set: set,
    remove: remove,
    clearAll: clearAll,
    exportData: exportData,
    importData: importData,
    computeGroups: computeGroups,
    renderOverviewPanel: renderOverviewPanel,
    renderStockStrip: renderStockStrip,
    renderStockActionBtn: renderStockActionBtn,
    openEditModal: openEditModal,
    openSyncModal: openSyncModal
  };
})();
