/* 持仓组合管理（仅保存在本地 localStorage：支持分币种明细、参考汇率统一折算、现金仓位水位、分批买卖流水与已实现盈亏） */
(function () {
  "use strict";

  var STORE_KEY = "stockdash.portfolio.v1";
  var META_KEY = "stockdash.portfolio.meta.v1";
  var SNAP_KEY = "stockdash.portfolio.snaps.v1";
  var MAX_SNAPS = 400;
  var CUR_LIST = ["USD", "HKD", "CNY", "KRW"];
  var BASE_CURS = ["USD", "CNY", "HKD"];
  var BENCH_LIST = [
    { id: "NONE", label: "不叠加" },
    { id: "SPY", label: "标普500", url: "https://web.ifzq.gtimg.cn/appstock/app/usfqkline/get?param=usSPY.AM,day,,,520,qfq" },
    { id: "CSI300", label: "沪深300", url: "https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get?param=sh000300,day,,,520,qfq" },
    { id: "HSI", label: "恒生指数", url: "https://web.ifzq.gtimg.cn/appstock/app/hkfqkline/get?param=hkHSI,day,,,520,qfq" }
  ];
  var BENCH_MAP = {};
  BENCH_LIST.forEach(function (b) { BENCH_MAP[b.id] = b; });
  var CURVE_RANGES = [
    { id: "1M", label: "1月", days: 31 },
    { id: "3M", label: "3月", days: 92 },
    { id: "YTD", label: "今年", ytd: true },
    { id: "1Y", label: "1年", days: 366 },
    { id: "ALL", label: "全部" }
  ];
  var CURVE_RANGE_MAP = {};
  CURVE_RANGES.forEach(function (r) { CURVE_RANGE_MAP[r.id] = r; });
  var SORT_KEYS = { name: 1, mktVal: 1, dayPnl: 1, pnl: 1, pnlPct: 1, totalReturn: 1, weight: 1 };
  var CUR_ORDER = { USD: 0, HKD: 1, KRW: 2, CNY: 3 };
  var CUR_LABEL = { USD: "美元 USD", HKD: "港元 HKD", KRW: "韩元 KRW", CNY: "人民币 CNY" };
  var CUR_SHORT = { USD: "USD", HKD: "HKD", CNY: "CNY", KRW: "KRW" };
  var MAX_TRADES_PER_STOCK = 100;
  var MAX_CLOSED_TRADES = 200;
  var SS_US_DIAG_KEY = "stockdash.portfolio.usdiag.v1";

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
  function normInputTicker(raw) {
    var s = String(raw || "").trim().toUpperCase();
    if (!s) return "";
    if (/^\d{6}$/.test(s)) {
      if (/^6/.test(s)) return s + ".SS";
      if (/^[489]/.test(s)) return s + ".BJ";
      return s + ".SZ";
    }
    if (/^\d{3,5}$/.test(s)) {
      var d = s.replace(/^0+/, "") || "0";
      while (d.length < 4) d = "0" + d;
      return d + ".HK";
    }
    return normTicker(s);
  }
  function inferCurrency(ticker, cur) {
    if (cur) return String(cur).toUpperCase();
    var t = normTicker(ticker);
    if (/\.K[SQ]$/.test(t)) return "KRW";
    if (/\.HK$/.test(t)) return "HKD";
    if (/\.(SS|SH|SZ|BJ)$/.test(t)) return "CNY";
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
    if (/\.(SS|SH|SZ|BJ)$/.test(t)) return "CN";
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

  function todayYmd() {
    var SD = window.StockDash;
    if (SD && typeof SD.bjToday === "function") return SD.bjToday();
    try {
      var s = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit"
      }).format(new Date());
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    } catch (e) {}
    return new Date().toISOString().slice(0, 10);
  }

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

  // ------------------------------------------------------------ FX conversion (real fxRates from data/stocks.json)
  function getFxRates() {
    var SD = window.StockDash;
    var fx = SD && SD.state && SD.state.data && SD.state.data.fxRates;
    if (!fx || typeof fx !== "object") return null;
    var out = {};
    if (isNum(Number(fx.USDHKD)) && Number(fx.USDHKD) > 0) out.USDHKD = Number(fx.USDHKD);
    if (isNum(Number(fx.USDCNY)) && Number(fx.USDCNY) > 0) out.USDCNY = Number(fx.USDCNY);
    if (isNum(Number(fx.USDKRW)) && Number(fx.USDKRW) > 0) out.USDKRW = Number(fx.USDKRW);
    if (typeof fx.updatedAt === "string" && fx.updatedAt) out.updatedAt = fx.updatedAt;
    return Object.keys(out).length ? out : null;
  }

  function ratePerUsd(cur, fx) {
    var c = String(cur || "").toUpperCase();
    if (c === "USD") return 1;
    if (!fx) return null;
    if (c === "HKD") return isNum(fx.USDHKD) && fx.USDHKD > 0 ? fx.USDHKD : null;
    if (c === "CNY") return isNum(fx.USDCNY) && fx.USDCNY > 0 ? fx.USDCNY : null;
    if (c === "KRW") return isNum(fx.USDKRW) && fx.USDKRW > 0 ? fx.USDKRW : null;
    return null;
  }

  function convertAmount(amount, fromCur, toCur, fxRates) {
    if (!isNum(amount)) return null;
    var f = String(fromCur || "").toUpperCase();
    var t = String(toCur || "").toUpperCase();
    if (!f || !t) return null;
    if (f === t) return amount;
    var fx = fxRates || getFxRates();
    var rf = ratePerUsd(f, fx);
    var rt = ratePerUsd(t, fx);
    if (!isNum(rf) || !isNum(rt) || rf <= 0 || rt <= 0) return null;
    return (amount / rf) * rt;
  }

  // ------------------------------------------------------------ storage
  var holdings = {};
  var meta = defaultMeta();
  var snapshots = []; // sorted ascending by date: [{ date, baseCur, totalAssets, usdAssets, totalEquity, totalCash, totalPnl, manual }]

  function defaultMeta() {
    return {
      baseCur: "USD",
      bench: "SPY",
      curveRange: "ALL",
      curveCollapsed: false,
      diagCollapsed: false,
      sortKey: "mktVal",
      sortDir: -1,
      cash: { USD: 0, HKD: 0, CNY: 0, KRW: 0 },
      closedRealized: { USD: 0, HKD: 0, CNY: 0, KRW: 0 },
      closedDividends: { USD: 0, HKD: 0, CNY: 0, KRW: 0 },
      closedTrades: []
    };
  }

  function sanitizeSnapshot(raw) {
    if (!raw || typeof raw !== "object") return null;
    var d = String(raw.date || "").trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
    var ta = Number(raw.totalAssets);
    if (!isNum(ta) || ta <= 0 || ta >= 1e15) return null;
    var bc = String(raw.baseCur || "USD").toUpperCase();
    if (BASE_CURS.indexOf(bc) < 0) bc = "USD";
    var usd = raw.usdAssets !== undefined && raw.usdAssets !== null ? Number(raw.usdAssets) : null;
    if (!isNum(usd) || usd <= 0) {
      var conv = convertAmount(ta, bc, "USD");
      usd = isNum(conv) && conv > 0 ? conv : (bc === "USD" ? ta : null);
    }
    var eq = raw.totalEquity !== undefined && raw.totalEquity !== null ? Number(raw.totalEquity) : null;
    var ca = raw.totalCash !== undefined && raw.totalCash !== null ? Number(raw.totalCash) : null;
    var pnl = raw.totalPnl !== undefined && raw.totalPnl !== null ? Number(raw.totalPnl) : null;
    var out = {
      date: d,
      baseCur: bc,
      totalAssets: ta
    };
    if (isNum(usd) && usd > 0) out.usdAssets = usd;
    if (isNum(eq) && eq >= 0) out.totalEquity = eq;
    if (isNum(ca) && ca >= 0) out.totalCash = ca;
    if (isNum(pnl)) out.totalPnl = pnl;
    if (raw.manual) out.manual = true;
    return out;
  }

  function sanitizeSnapshotsList(list) {
    if (!Array.isArray(list)) return [];
    var byDate = {};
    list.forEach(function (it) {
      var clean = sanitizeSnapshot(it);
      if (clean) byDate[clean.date] = clean;
    });
    return Object.keys(byDate).sort().slice(-MAX_SNAPS).map(function (k) { return byDate[k]; });
  }

  function sanitizeTrade(raw) {
    if (!raw || typeof raw !== "object") return null;
    var side = raw.side === "sell" ? "sell" : raw.side === "buy" ? "buy" : raw.side === "dividend" ? "dividend" : "";
    if (!side) return null;
    var d = String(raw.date || "").trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) d = todayYmd();
    if (side === "dividend") {
      var amt = Number(raw.amount);
      if (!isNum(amt) || amt <= 0 || amt >= 1e15) return null;
      var divOut = {
        id: typeof raw.id === "string" && raw.id ? raw.id.slice(0, 24) : (d + "-div-" + Math.random().toString(36).slice(2, 7)),
        date: d,
        side: "dividend",
        amount: amt
      };
      if (typeof raw.note === "string" && raw.note.trim()) divOut.note = raw.note.trim().slice(0, 60);
      return divOut;
    }
    var shares = Number(raw.shares);
    var price = Number(raw.price);
    var fee = Number(raw.fee || 0);
    if (!isNum(shares) || shares <= 0 || !isNum(price) || price <= 0 || !isFinite(shares * price)) return null;
    if (!isNum(fee) || fee < 0) fee = 0;
    var out = {
      id: typeof raw.id === "string" && raw.id ? raw.id.slice(0, 24) : (d + "-" + side + "-" + Math.random().toString(36).slice(2, 7)),
      date: d,
      side: side,
      shares: shares,
      price: price,
      fee: fee
    };
    if (typeof raw.note === "string" && raw.note.trim()) out.note = raw.note.trim().slice(0, 60);
    if (isNum(Number(raw.realized))) out.realized = Number(raw.realized);
    return out;
  }

  function sanitizeClosedTrade(raw) {
    if (!raw || typeof raw !== "object") return null;
    var tk = normTicker(raw.ticker);
    if (!tk) return null;
    var base = sanitizeTrade(raw);
    if (!base) return null;
    base.ticker = tk;
    base.name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 40) : tk;
    base.currency = inferCurrency(tk, raw.currency);
    return base;
  }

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
    if (isNum(Number(raw.realizedPnl)) && Number(raw.realizedPnl) !== 0) out.realizedPnl = Number(raw.realizedPnl);
    if (isNum(Number(raw.dividendTotal)) && Number(raw.dividendTotal) > 0) out.dividendTotal = Number(raw.dividendTotal);
    if (Array.isArray(raw.trades) && raw.trades.length) {
      var cleanTrades = [];
      raw.trades.forEach(function (tr) {
        var ct = sanitizeTrade(tr);
        if (ct) cleanTrades.push(ct);
      });
      if (cleanTrades.length) out.trades = cleanTrades.slice(-MAX_TRADES_PER_STOCK);
    }
    return out;
  }

  function sanitizeMeta(raw) {
    var d = defaultMeta();
    if (!raw || typeof raw !== "object") return d;
    var bc = String(raw.baseCur || "").toUpperCase();
    if (BASE_CURS.indexOf(bc) >= 0) d.baseCur = bc;
    var bn = String(raw.bench || "").toUpperCase();
    if (BENCH_MAP[bn]) d.bench = bn;
    var cr = String(raw.curveRange || "").toUpperCase();
    if (CURVE_RANGE_MAP[cr]) d.curveRange = cr;
    d.curveCollapsed = !!raw.curveCollapsed;
    d.diagCollapsed = !!raw.diagCollapsed;
    if (typeof raw.sortKey === "string" && SORT_KEYS[raw.sortKey]) d.sortKey = raw.sortKey;
    if (raw.sortDir === 1 || raw.sortDir === -1) d.sortDir = raw.sortDir;
    if (raw.cash && typeof raw.cash === "object") {
      CUR_LIST.forEach(function (c) {
        var v = Number(raw.cash[c]);
        if (isNum(v) && v >= 0 && v < 1e15) d.cash[c] = v;
      });
    }
    if (raw.closedRealized && typeof raw.closedRealized === "object") {
      CUR_LIST.forEach(function (c) {
        var v = Number(raw.closedRealized[c]);
        if (isNum(v) && Math.abs(v) < 1e15) d.closedRealized[c] = v;
      });
    }
    if (raw.closedDividends && typeof raw.closedDividends === "object") {
      CUR_LIST.forEach(function (c) {
        var v = Number(raw.closedDividends[c]);
        if (isNum(v) && v >= 0 && v < 1e15) d.closedDividends[c] = v;
      });
    }
    if (Array.isArray(raw.closedTrades) && raw.closedTrades.length) {
      var ctList = [];
      raw.closedTrades.forEach(function (item) {
        var ct = sanitizeClosedTrade(item);
        if (ct) ctList.push(ct);
      });
      if (ctList.length) d.closedTrades = ctList.slice(-MAX_CLOSED_TRADES);
    }
    return d;
  }

  function load() {
    holdings = {};
    meta = defaultMeta();
    snapshots = [];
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
    try {
      var rawM = JSON.parse(localStorage.getItem(META_KEY) || "null");
      if (rawM && typeof rawM === "object") meta = sanitizeMeta(rawM);
    } catch (e) {}
    try {
      var rawS = JSON.parse(localStorage.getItem(SNAP_KEY) || "null");
      if (Array.isArray(rawS)) snapshots = sanitizeSnapshotsList(rawS);
    } catch (e) {}
  }

  // [FIX-H7] 原先 save() 吞掉 localStorage.setItem 异常且无返回值，导致存储禁用/满额时界面误报保存成功
  function save() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(holdings)); return true; } catch (e) { return false; }
  }
  function saveMeta() {
    try { localStorage.setItem(META_KEY, JSON.stringify(meta)); return true; } catch (e) { return false; }
  }
  function saveSnaps() {
    try { localStorage.setItem(SNAP_KEY, JSON.stringify(snapshots)); return true; } catch (e) { return false; }
  }
  load();

  function cloneEntry(h) {
    var out = Object.assign({}, h);
    if (Array.isArray(h.trades)) out.trades = h.trades.map(function (t) { return Object.assign({}, t); });
    return out;
  }
  function getAll() {
    var out = {};
    Object.keys(holdings).forEach(function (k) { out[k] = cloneEntry(holdings[k]); });
    return out;
  }
  function get(ticker) {
    var tk = normTicker(ticker);
    return holdings[tk] ? cloneEntry(holdings[tk]) : null;
  }
  function getMeta() {
    return {
      baseCur: meta.baseCur,
      bench: meta.bench,
      curveRange: meta.curveRange || "ALL",
      curveCollapsed: !!meta.curveCollapsed,
      diagCollapsed: !!meta.diagCollapsed,
      sortKey: meta.sortKey || "mktVal",
      sortDir: meta.sortDir === 1 ? 1 : -1,
      cash: Object.assign({}, meta.cash),
      closedRealized: Object.assign({}, meta.closedRealized),
      closedDividends: Object.assign({}, meta.closedDividends),
      closedTrades: Array.isArray(meta.closedTrades) ? meta.closedTrades.map(function (t) { return Object.assign({}, t); }) : []
    };
  }
  function getSnapshots() {
    return snapshots.map(function (s) { return Object.assign({}, s); });
  }
  function upsertSnapshot(rawSnap) {
    var clean = sanitizeSnapshot(rawSnap);
    if (!clean) return false;
    var prev = snapshots.slice();
    var next = snapshots.filter(function (s) { return s.date !== clean.date; });
    next.push(clean);
    next.sort(function (a, b) { return a.date.localeCompare(b.date); });
    if (next.length > MAX_SNAPS) next = next.slice(-MAX_SNAPS);
    snapshots = next;
    if (!saveSnaps()) { snapshots = prev; return false; }
    return true;
  }
  function removeSnapshot(dateStr) {
    var d = String(dateStr || "").trim().slice(0, 10);
    var prev = snapshots.slice();
    var next = snapshots.filter(function (s) { return s.date !== d; });
    if (next.length === prev.length) return false;
    snapshots = next;
    if (!saveSnaps()) { snapshots = prev; return false; }
    return true;
  }
  function setBenchmark(benchId) {
    var b = String(benchId || "NONE").toUpperCase();
    if (!BENCH_MAP[b]) return false;
    var prev = meta.bench;
    meta.bench = b;
    if (!saveMeta()) { meta.bench = prev; return false; }
    return true;
  }
  function setCurveRange(rangeId) {
    var r = String(rangeId || "ALL").toUpperCase();
    if (!CURVE_RANGE_MAP[r]) return false;
    var prev = meta.curveRange;
    meta.curveRange = r;
    if (!saveMeta()) { meta.curveRange = prev; return false; }
    return true;
  }
  function setSort(key) {
    if (!SORT_KEYS[key]) return false;
    var prevKey = meta.sortKey;
    var prevDir = meta.sortDir;
    if (meta.sortKey === key) {
      meta.sortDir = meta.sortDir === 1 ? -1 : 1;
    } else {
      meta.sortKey = key;
      meta.sortDir = key === "name" ? 1 : -1;
    }
    if (!saveMeta()) { meta.sortKey = prevKey; meta.sortDir = prevDir; return false; }
    return true;
  }
  function recordAutoSnapshot(sum) {
    if (!sum || !sum.hasTotal || !isNum(sum.totalAssets) || sum.totalAssets <= 0) return false;
    var today = todayYmd();
    var curSnap = null;
    for (var i = 0; i < snapshots.length; i++) {
      if (snapshots[i].date === today) { curSnap = snapshots[i]; break; }
    }
    if (curSnap && curSnap.manual) return false; // 不覆盖用户手动录入的当日快照
    var usdVal = convertAmount(sum.totalAssets, sum.baseCur, "USD", sum.fx);
    var nextObj = {
      date: today,
      baseCur: sum.baseCur,
      totalAssets: Math.round(sum.totalAssets * 100) / 100,
      usdAssets: isNum(usdVal) && usdVal > 0 ? Math.round(usdVal * 100) / 100 : undefined,
      totalEquity: isNum(sum.totalEquity) ? Math.round(sum.totalEquity * 100) / 100 : undefined,
      totalCash: isNum(sum.totalCash) ? Math.round(sum.totalCash * 100) / 100 : undefined,
      totalPnl: isNum(sum.totalPnl) ? Math.round(sum.totalPnl * 100) / 100 : undefined
    };
    if (curSnap && curSnap.baseCur === nextObj.baseCur && Math.abs(curSnap.totalAssets - nextObj.totalAssets) < 0.01) {
      return false;
    }
    return upsertSnapshot(nextObj);
  }
  function setBaseCurrency(cur) {
    var c = String(cur || "").toUpperCase();
    if (BASE_CURS.indexOf(c) < 0) return false;
    var prev = meta.baseCur;
    meta.baseCur = c;
    if (!saveMeta()) { meta.baseCur = prev; return false; }
    return true;
  }
  function setCashMap(nextCash) {
    if (!nextCash || typeof nextCash !== "object") return false;
    var prev = Object.assign({}, meta.cash);
    var merged = Object.assign({}, meta.cash);
    CUR_LIST.forEach(function (c) {
      if (nextCash[c] === undefined || nextCash[c] === null || nextCash[c] === "") return;
      var v = Number(nextCash[c]);
      if (isNum(v) && v >= 0 && v < 1e15) merged[c] = v;
    });
    meta.cash = merged;
    if (!saveMeta()) { meta.cash = prev; return false; }
    return true;
  }
  function set(ticker, entry) {
    var tk = normTicker(ticker);
    var prev = holdings[tk];
    var merged = entry && typeof entry === "object" ? Object.assign({}, entry) : entry;
    // 快捷编辑持股数/均价时默认保留该股已有交易流水、累计已实现盈亏与累计现金分红
    if (prev && merged && typeof merged === "object") {
      if (merged.realizedPnl === undefined && isNum(prev.realizedPnl)) merged.realizedPnl = prev.realizedPnl;
      if (merged.dividendTotal === undefined && isNum(prev.dividendTotal)) merged.dividendTotal = prev.dividendTotal;
      if (merged.trades === undefined && Array.isArray(prev.trades)) merged.trades = prev.trades;
    }
    var clean = sanitizeEntry(merged, tk);
    if (!tk || !clean) return false;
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

  function archiveClosedTrade(trObj, tk, name, cur) {
    if (!Array.isArray(meta.closedTrades)) meta.closedTrades = [];
    var ct = sanitizeClosedTrade(Object.assign({}, trObj, { ticker: tk, name: name, currency: cur }));
    if (!ct) return;
    meta.closedTrades.push(ct);
    if (meta.closedTrades.length > MAX_CLOSED_TRADES) {
      meta.closedTrades = meta.closedTrades.slice(-MAX_CLOSED_TRADES);
    }
  }

  function applyCashDelta(cur, delta) {
    if (!cur || !isNum(delta) || CUR_LIST.indexOf(cur) < 0) return null;
    var base = isNum(meta.cash[cur]) ? meta.cash[cur] : 0;
    var next = Math.max(0, Math.round((base + delta) * 100) / 100);
    meta.cash[cur] = next;
    return next;
  }

  /**
   * 录入一笔分批买入 / 卖出 / 现金分红（加权移动平均成本法）：
   * - 买入：新均价 = (原持仓总成本 + 买入成交额 + 手续费) / 新持股数
   * - 卖出：本次已实现盈亏 = (卖出价 - 原均价) * 卖出股数 - 手续费；若全部清仓，将累计已实现盈亏、累计分红与交易流水归档至 meta 并移除 0 股持仓
   * - 现金分红：不改变持股数与均价，将税后现金分红累计到该股 dividendTotal（未持仓时并入 meta.closedDividends[cur] 并归档流水）
   * - 可选 linkCash: true 时，同步增减对应币种现金余额（买入扣减、卖出与分红增加）
   */
  function recordTrade(ticker, tradeRaw) {
    var tk = normTicker(ticker);
    if (!tk) return { ok: false, error: "请选择股票。" };
    var tr = sanitizeTrade(tradeRaw);
    if (!tr) {
      return {
        ok: false,
        error: tradeRaw && tradeRaw.side === "dividend" ? "请输入大于 0 的税后现金分红金额。" : "请输入大于 0 的成交股数与成交单价。"
      };
    }

    var linkCash = !!(tradeRaw && tradeRaw.linkCash);
    var prevH = holdings[tk] ? cloneEntry(holdings[tk]) : null;
    var prevMeta = getMeta();
    var info = resolveStockInfo(tk);
    var cur = (prevH && prevH.currency) || inferCurrency(tk, tradeRaw.currency || info.currency);
    var name = (prevH && prevH.name) || (tradeRaw.name && String(tradeRaw.name).trim()) || info.name || tk;
    var mkt = (prevH && prevH.market) || s0market(tk) || inferMarket(tk);

    if (tr.side === "dividend") {
      if (prevH) {
        var dTrades = Array.isArray(prevH.trades) ? prevH.trades.slice() : [];
        dTrades.push(tr);
        var nextDivTotal = (isNum(prevH.dividendTotal) ? prevH.dividendTotal : 0) + tr.amount;
        var dEntry = sanitizeEntry({
          shares: prevH.shares,
          avgCost: prevH.avgCost,
          currency: cur,
          name: name,
          market: mkt,
          note: prevH.note || "",
          realizedPnl: isNum(prevH.realizedPnl) ? prevH.realizedPnl : 0,
          dividendTotal: nextDivTotal,
          trades: dTrades.slice(-MAX_TRADES_PER_STOCK)
        }, tk);
        if (!dEntry) return { ok: false, error: "分红数据无效。" };
        holdings[tk] = dEntry;
        var dCashBal = linkCash ? applyCashDelta(cur, tr.amount) : null;
        if (!save() || (linkCash && !saveMeta())) {
          holdings[tk] = prevH;
          meta = prevMeta;
          save();
          if (linkCash) saveMeta();
          return { ok: false, error: "保存失败：浏览器本地存储不可用或空间已满。" };
        }
        return { ok: true, closed: false, shares: dEntry.shares, avgCost: dEntry.avgCost, dividendTotal: nextDivTotal, trade: tr, cashBalance: dCashBal };
      }
      if (!isNum(meta.closedDividends[cur])) meta.closedDividends[cur] = 0;
      meta.closedDividends[cur] += tr.amount;
      archiveClosedTrade(tr, tk, name, cur);
      var cdCashBal = linkCash ? applyCashDelta(cur, tr.amount) : null;
      if (!saveMeta()) {
        meta = prevMeta;
        return { ok: false, error: "保存失败：浏览器本地存储不可用或空间已满。" };
      }
      return { ok: true, closed: false, shares: 0, avgCost: 0, dividendTotal: meta.closedDividends[cur], trade: tr, cashBalance: cdCashBal };
    }

    if (tr.side === "buy") {
      var oldShares = prevH ? prevH.shares : 0;
      var oldCost = prevH ? prevH.shares * prevH.avgCost : 0;
      var addCost = tr.shares * tr.price + tr.fee;
      var newShares = oldShares + tr.shares;
      if (!isNum(newShares) || newShares <= 0 || !isFinite(oldCost + addCost)) {
        return { ok: false, error: "交易金额超出有效范围。" };
      }
      var newAvg = (oldCost + addCost) / newShares;
      var trades = (prevH && Array.isArray(prevH.trades) ? prevH.trades.slice() : []);
      trades.push(tr);
      var entry = {
        shares: newShares,
        avgCost: newAvg,
        currency: cur,
        name: name,
        market: mkt,
        note: (prevH && prevH.note) || "",
        realizedPnl: (prevH && isNum(prevH.realizedPnl)) ? prevH.realizedPnl : 0,
        dividendTotal: (prevH && isNum(prevH.dividendTotal)) ? prevH.dividendTotal : 0,
        trades: trades.slice(-MAX_TRADES_PER_STOCK)
      };
      var clean = sanitizeEntry(entry, tk);
      if (!clean) return { ok: false, error: "交易数据无效。" };
      holdings[tk] = clean;
      var bCashBal = linkCash ? applyCashDelta(cur, -addCost) : null;
      if (!save() || (linkCash && !saveMeta())) {
        if (prevH) holdings[tk] = prevH; else delete holdings[tk];
        meta = prevMeta;
        save();
        if (linkCash) saveMeta();
        return { ok: false, error: "保存失败：浏览器本地存储不可用或空间已满。" };
      }
      return { ok: true, closed: false, shares: clean.shares, avgCost: clean.avgCost, realized: 0, trade: tr, cashBalance: bCashBal };
    }

    // 卖出
    if (!prevH || !(prevH.shares > 0)) {
      return { ok: false, error: "当前无 " + tk + " 持仓，无法录入卖出。" };
    }
    if (tr.shares > prevH.shares + 1e-9) {
      return { ok: false, error: "卖出股数不能大于当前持股数（" + fmtShares(prevH.shares) + " 股）。" };
    }
    var realized = (tr.price - prevH.avgCost) * tr.shares - tr.fee;
    tr.realized = realized;
    var remShares = prevH.shares - tr.shares;
    var totalRealizedForPos = (isNum(prevH.realizedPnl) ? prevH.realizedPnl : 0) + realized;
    var prevDivTotal = isNum(prevH.dividendTotal) ? prevH.dividendTotal : 0;
    var sellProceeds = Math.max(0, tr.shares * tr.price - tr.fee);

    if (remShares <= 1e-9) {
      // 全部清仓：累计已实现盈亏、累计分红与全量流水并入 meta
      delete holdings[tk];
      if (!isNum(meta.closedRealized[cur])) meta.closedRealized[cur] = 0;
      meta.closedRealized[cur] += totalRealizedForPos;
      if (prevDivTotal > 0) {
        if (!isNum(meta.closedDividends[cur])) meta.closedDividends[cur] = 0;
        meta.closedDividends[cur] += prevDivTotal;
      }
      var allClosed = (Array.isArray(prevH.trades) ? prevH.trades.slice() : []);
      allClosed.push(tr);
      allClosed.forEach(function (item) { archiveClosedTrade(item, tk, name, cur); });
      var csCashBal = linkCash ? applyCashDelta(cur, sellProceeds) : null;
      if (!save() || !saveMeta()) {
        holdings[tk] = prevH;
        meta = prevMeta;
        save();
        saveMeta();
        return { ok: false, error: "保存失败：浏览器本地存储不可用或空间已满。" };
      }
      return { ok: true, closed: true, shares: 0, avgCost: prevH.avgCost, realized: realized, totalRealized: totalRealizedForPos, trade: tr, cashBalance: csCashBal };
    }

    var sTrades = Array.isArray(prevH.trades) ? prevH.trades.slice() : [];
    sTrades.push(tr);
    var sEntry = sanitizeEntry({
      shares: remShares,
      avgCost: prevH.avgCost,
      currency: cur,
      name: name,
      market: mkt,
      note: prevH.note || "",
      realizedPnl: totalRealizedForPos,
      dividendTotal: prevDivTotal,
      trades: sTrades.slice(-MAX_TRADES_PER_STOCK)
    }, tk);
    if (!sEntry) return { ok: false, error: "交易数据无效。" };
    holdings[tk] = sEntry;
    var psCashBal = linkCash ? applyCashDelta(cur, sellProceeds) : null;
    if (!save() || (linkCash && !saveMeta())) {
      holdings[tk] = prevH;
      meta = prevMeta;
      save();
      if (linkCash) saveMeta();
      return { ok: false, error: "保存失败：浏览器本地存储不可用或空间已满。" };
    }
    return { ok: true, closed: false, shares: sEntry.shares, avgCost: sEntry.avgCost, realized: realized, totalRealized: totalRealizedForPos, trade: tr, cashBalance: psCashBal };
  }

  function replayTrades(tradesList) {
    var shares = 0, avgCost = 0, realizedPnl = 0, dividendTotal = 0;
    var out = [];
    for (var i = 0; i < tradesList.length; i++) {
      var tr = Object.assign({}, tradesList[i]);
      if (tr.side === "dividend") {
        dividendTotal += tr.amount;
        out.push(tr);
      } else if (tr.side === "buy") {
        var newSh = shares + tr.shares;
        var newCost = shares * avgCost + tr.shares * tr.price + (tr.fee || 0);
        if (!isNum(newSh) || newSh <= 0) return { ok: false, error: "重算持股数量无效。" };
        avgCost = newCost / newSh;
        shares = newSh;
        out.push(tr);
      } else if (tr.side === "sell") {
        if (tr.shares > shares + 1e-6) {
          return { ok: false, error: "撤回该买入将导致后续卖出股数不足，请先撤回对应卖出记录。" };
        }
        var r = (tr.price - avgCost) * tr.shares - (tr.fee || 0);
        tr.realized = r;
        realizedPnl += r;
        shares = Math.max(0, shares - tr.shares);
        if (shares <= 1e-9) { shares = 0; avgCost = 0; }
        out.push(tr);
      }
    }
    return { ok: true, shares: shares, avgCost: avgCost, realizedPnl: realizedPnl, dividendTotal: dividendTotal, trades: out };
  }

  /**
   * 撤回/删除单笔交易或分红流水：
   * - 已清仓/未持仓归档流水（source === "closed"）：从 meta.closedTrades 移除，并回冲对应 closedRealized / closedDividends
   * - 在持流水（source === "active"）：
   *   1) 分红：直接扣减该股 dividendTotal 并移除流水
   *   2) 买卖：若完整流水可重放匹配当前持股与均价，则移除后按加权平均重算；若含手动底仓，则仅允许精确撤回最后一笔买卖
   */
  function deleteTrade(ticker, tradeId, sourceOpt) {
    var tk = normTicker(ticker);
    var id = String(tradeId || "").trim();
    if (!tk || !id) return { ok: false, error: "流水参数无效。" };

    var prevMeta = getMeta();
    if (sourceOpt === "closed" || !holdings[tk]) {
      var list = Array.isArray(meta.closedTrades) ? meta.closedTrades : [];
      var cIdx = -1;
      for (var ci = 0; ci < list.length; ci++) {
        if (list[ci].ticker === tk && list[ci].id === id) { cIdx = ci; break; }
      }
      if (cIdx < 0) return { ok: false, error: "未找到对应归档流水。" };
      var removed = list[cIdx];
      var cCur = removed.currency || inferCurrency(tk);
      meta.closedTrades = list.slice(0, cIdx).concat(list.slice(cIdx + 1));
      if (removed.side === "dividend" && isNum(removed.amount)) {
        meta.closedDividends[cCur] = Math.max(0, Math.round(((meta.closedDividends[cCur] || 0) - removed.amount) * 100) / 100);
      } else if (removed.side === "sell" && isNum(removed.realized)) {
        meta.closedRealized[cCur] = Math.round(((meta.closedRealized[cCur] || 0) - removed.realized) * 100) / 100;
      }
      if (!saveMeta()) {
        meta = prevMeta;
        return { ok: false, error: "保存失败：浏览器本地存储不可用或空间已满。" };
      }
      return { ok: true, source: "closed", removed: removed };
    }

    var prevH = cloneEntry(holdings[tk]);
    var trades = Array.isArray(prevH.trades) ? prevH.trades.slice() : [];
    var idx = -1;
    for (var i = 0; i < trades.length; i++) {
      if (trades[i].id === id) { idx = i; break; }
    }
    if (idx < 0) return { ok: false, error: "未找到对应持仓流水。" };
    var target = trades[idx];
    var rest = trades.slice(0, idx).concat(trades.slice(idx + 1));

    if (target.side === "dividend") {
      var nextDiv = Math.max(0, (isNum(prevH.dividendTotal) ? prevH.dividendTotal : 0) - target.amount);
      var dNext = sanitizeEntry(Object.assign({}, prevH, { dividendTotal: nextDiv, trades: rest }), tk);
      if (!dNext) return { ok: false, error: "更新分红失败。" };
      holdings[tk] = dNext;
      if (!save()) { holdings[tk] = prevH; return { ok: false, error: "保存失败：浏览器本地存储不可用或空间已满。" }; }
      return { ok: true, source: "active", removed: target, shares: dNext.shares, avgCost: dNext.avgCost };
    }

    // 尝试基于全量流水重放验证是否与当前持股/均价一致
    var fullReplay = replayTrades(trades);
    var matchesFull = fullReplay.ok &&
      Math.abs(fullReplay.shares - prevH.shares) < 1e-4 &&
      (fullReplay.shares <= 1e-9 || Math.abs(fullReplay.avgCost - prevH.avgCost) < 1e-3);

    if (matchesFull) {
      var nextReplay = replayTrades(rest);
      if (!nextReplay.ok) return { ok: false, error: nextReplay.error };
      if (nextReplay.shares <= 1e-9) {
        delete holdings[tk];
        if (!save()) { holdings[tk] = prevH; return { ok: false, error: "保存失败：浏览器本地存储不可用或空间已满。" }; }
        return { ok: true, source: "active", removed: target, removedHolding: true, shares: 0, avgCost: 0 };
      }
      var rNext = sanitizeEntry({
        shares: nextReplay.shares,
        avgCost: nextReplay.avgCost,
        currency: prevH.currency,
        name: prevH.name,
        market: prevH.market,
        note: prevH.note || "",
        realizedPnl: nextReplay.realizedPnl,
        dividendTotal: nextReplay.dividendTotal,
        trades: nextReplay.trades
      }, tk);
      if (!rNext) return { ok: false, error: "重算持仓数据无效。" };
      holdings[tk] = rNext;
      if (!save()) { holdings[tk] = prevH; return { ok: false, error: "保存失败：浏览器本地存储不可用或空间已满。" }; }
      return { ok: true, source: "active", removed: target, shares: rNext.shares, avgCost: rNext.avgCost };
    }

    // 含手动底仓：仅允许逆向撤回最后一笔买卖流水
    var lastBsIdx = -1;
    for (var j = trades.length - 1; j >= 0; j--) {
      if (trades[j].side === "buy" || trades[j].side === "sell") { lastBsIdx = j; break; }
    }
    if (idx !== lastBsIdx) {
      return { ok: false, error: "该持仓含手动编辑底仓，仅支持撤回最近一笔买卖流水。" };
    }
    var invShares, invAvg, invRealized = isNum(prevH.realizedPnl) ? prevH.realizedPnl : 0;
    if (target.side === "buy") {
      invShares = prevH.shares - target.shares;
      if (invShares <= 1e-9) {
        delete holdings[tk];
        if (!save()) { holdings[tk] = prevH; return { ok: false, error: "保存失败：浏览器本地存储不可用或空间已满。" }; }
        return { ok: true, source: "active", removed: target, removedHolding: true, shares: 0, avgCost: 0 };
      }
      var prevCostTotal = prevH.shares * prevH.avgCost - (target.shares * target.price + (target.fee || 0));
      if (!(prevCostTotal > 0)) return { ok: false, error: "撤回后成本为非正值，无法自动回冲，请使用「编辑」直接修正。" };
      invAvg = prevCostTotal / invShares;
    } else {
      invShares = prevH.shares + target.shares;
      invAvg = prevH.avgCost;
      if (isNum(target.realized)) invRealized -= target.realized;
    }
    var hNext = sanitizeEntry(Object.assign({}, prevH, {
      shares: invShares,
      avgCost: invAvg,
      realizedPnl: invRealized,
      trades: rest
    }), tk);
    if (!hNext) return { ok: false, error: "回冲后持仓数据无效。" };
    holdings[tk] = hNext;
    if (!save()) { holdings[tk] = prevH; return { ok: false, error: "保存失败：浏览器本地存储不可用或空间已满。" }; }
    return { ok: true, source: "active", removed: target, shares: hNext.shares, avgCost: hNext.avgCost };
  }

  function getAllTrades(opts) {
    var filterTk = opts && opts.ticker ? normTicker(opts.ticker) : "";
    var filterSide = opts && opts.side ? String(opts.side) : "all";
    var rows = [];
    var seq = 0;
    Object.keys(holdings).forEach(function (tk) {
      if (filterTk && tk !== filterTk) return;
      var h = holdings[tk];
      if (!Array.isArray(h.trades)) return;
      var cur = h.currency || inferCurrency(tk);
      var nm = h.name || tk;
      h.trades.forEach(function (tr) {
        if (filterSide !== "all" && tr.side !== filterSide) return;
        rows.push(Object.assign({}, tr, {
          source: "active",
          ticker: tk,
          name: nm,
          currency: cur,
          _seq: ++seq
        }));
      });
    });
    if (Array.isArray(meta.closedTrades)) {
      meta.closedTrades.forEach(function (tr) {
        if (filterTk && tr.ticker !== filterTk) return;
        if (filterSide !== "all" && tr.side !== filterSide) return;
        rows.push(Object.assign({}, tr, {
          source: "closed",
          _seq: ++seq
        }));
      });
    }
    rows.sort(function (a, b) {
      var cmp = String(b.date || "").localeCompare(String(a.date || ""));
      return cmp !== 0 ? cmp : (b._seq - a._seq);
    });
    return rows.map(function (r) { delete r._seq; return r; });
  }

  function csvCell(v) {
    var s = String(v === null || v === undefined ? "" : v);
    if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function exportTradesCsv(opts) {
    var rows = getAllTrades(opts);
    var header = ["日期", "持仓状态", "股票代码", "股票名称", "类型", "币种", "股数", "单价", "手续费", "金额", "已实现盈亏", "备注"];
    var lines = [header.map(csvCell).join(",")];
    rows.forEach(function (r) {
      var sideLabel = r.side === "buy" ? "买入" : r.side === "sell" ? "卖出" : "现金分红";
      var amt = r.side === "dividend" ? r.amount : (isNum(r.shares) && isNum(r.price) ? Math.round(r.shares * r.price * 100) / 100 : "");
      lines.push([
        r.date || "",
        r.source === "closed" ? "已归档" : "持仓中",
        r.ticker || "",
        r.name || "",
        sideLabel,
        r.currency || "",
        r.side === "dividend" ? "" : r.shares,
        r.side === "dividend" ? "" : r.price,
        r.side === "dividend" ? "" : (r.fee || 0),
        amt,
        isNum(r.realized) ? Math.round(r.realized * 100) / 100 : "",
        r.note || ""
      ].map(csvCell).join(","));
    });
    return "\uFEFF" + lines.join("\r\n");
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
      if (isNum(h.realizedPnl) && h.realizedPnl !== 0) out[k].realizedPnl = h.realizedPnl;
      if (isNum(h.dividendTotal) && h.dividendTotal > 0) out[k].dividendTotal = h.dividendTotal;
      if (Array.isArray(h.trades) && h.trades.length) out[k].trades = h.trades;
    });
    return out;
  }
  function exportMeta() {
    var m = getMeta();
    var hasCash = CUR_LIST.some(function (c) { return m.cash[c] > 0; });
    var hasClosed = CUR_LIST.some(function (c) { return m.closedRealized[c] !== 0; });
    var hasClosedDiv = CUR_LIST.some(function (c) { return m.closedDividends[c] > 0; });
    var hasClosedTrades = Array.isArray(m.closedTrades) && m.closedTrades.length > 0;
    var hasSnaps = snapshots.length > 0;
    if (!hasCash && !hasClosed && !hasClosedDiv && !hasClosedTrades && !hasSnaps && m.baseCur === "USD") return null;
    if (hasSnaps) m.snaps = getSnapshots();
    return m;
  }
  function importMeta(rawMeta) {
    if (!rawMeta || typeof rawMeta !== "object") return true;
    var prev = getMeta();
    var prevS = snapshots.slice();
    meta = sanitizeMeta(rawMeta);
    var hasSnaps = Array.isArray(rawMeta.snaps);
    if (hasSnaps) snapshots = sanitizeSnapshotsList(rawMeta.snaps);
    if (!saveMeta() || (hasSnaps && !saveSnaps())) {
      meta = prev;
      snapshots = prevS;
      return false;
    }
    return true;
  }
  function mergeMetaWith(baseMeta, incMeta) {
    var cleanInc = sanitizeMeta(incMeta);
    var merged = sanitizeMeta(baseMeta);
    if (incMeta && typeof incMeta.baseCur === "string") merged.baseCur = cleanInc.baseCur;
    if (incMeta && typeof incMeta.bench === "string") merged.bench = cleanInc.bench;
    if (incMeta && typeof incMeta.curveRange === "string") merged.curveRange = cleanInc.curveRange;
    CUR_LIST.forEach(function (c) {
      if (cleanInc.cash[c] > 0) merged.cash[c] = cleanInc.cash[c];
      if (cleanInc.closedRealized[c] !== 0) merged.closedRealized[c] = cleanInc.closedRealized[c];
      if (cleanInc.closedDividends[c] > 0) merged.closedDividends[c] = cleanInc.closedDividends[c];
    });
    var seen = {};
    var combined = [];
    (merged.closedTrades || []).concat(cleanInc.closedTrades || []).forEach(function (t) {
      var k = (t.ticker || "") + "|" + (t.id || "") + "|" + (t.date || "");
      if (seen[k]) return;
      seen[k] = true;
      combined.push(t);
    });
    merged.closedTrades = combined.slice(-MAX_CLOSED_TRADES);
    return merged;
  }
  function importData(rawOrObj, mode) {
    var obj = rawOrObj;
    if (typeof rawOrObj === "string") {
      try { obj = b64Decode(rawOrObj); } catch (e) { return { ok: false, error: "持仓配置码格式无效，请确认完整复制。" }; }
    }
    if (!obj || typeof obj !== "object") return { ok: false, error: "持仓数据格式无效。" };
    // 支持纯持仓包 { v:1, p:{...} }、扩展包 { v:2, p:{...}, m:{...} }、联合自选包 { v:2, p:{...}, pm:{...} } 或直接 { NVDA: { shares, avgCost } }
    var map = (obj.p && typeof obj.p === "object") ? obj.p : (obj.portfolio && typeof obj.portfolio === "object") ? obj.portfolio : obj;
    var rawM = (obj.m && typeof obj.m === "object") ? obj.m : (obj.pm && typeof obj.pm === "object") ? obj.pm : null;
    var isMerge = mode === "merge";
    var next = isMerge ? getAll() : {};
    var count = 0;
    Object.keys(map).forEach(function (k) {
      if (k === "v" || k === "o" || k === "c" || k === "m" || k === "pm") return;
      var tk = normTicker(k);
      var clean = sanitizeEntry(map[k], tk);
      if (tk && clean) { next[tk] = clean; count++; }
    });
    var hasMetaCash = !!(rawM && rawM.cash && CUR_LIST.some(function (c) { return Number(rawM.cash[c]) > 0; }));
    var hasMetaSnaps = !!(rawM && Array.isArray(rawM.snaps) && rawM.snaps.length);
    var hasMetaDiv = !!(rawM && rawM.closedDividends && CUR_LIST.some(function (c) { return Number(rawM.closedDividends[c]) > 0; }));
    var hasMetaClosedTrades = !!(rawM && Array.isArray(rawM.closedTrades) && rawM.closedTrades.length);
    if (!count && !hasMetaCash && !hasMetaSnaps && !hasMetaDiv && !hasMetaClosedTrades && mode !== "replace_empty") {
      return { ok: false, error: "未识别到有效的持仓或现金记录（需包含大于 0 的持股数与成本价）。" };
    }
    var prev = holdings;
    var prevMeta = getMeta();
    var prevSnaps = snapshots.slice();
    holdings = next;
    if (rawM) meta = isMerge ? mergeMetaWith(prevMeta, rawM) : sanitizeMeta(rawM);
    if (hasMetaSnaps) snapshots = sanitizeSnapshotsList(isMerge ? prevSnaps.concat(rawM.snaps) : rawM.snaps);
    if (!save() || (rawM && !saveMeta()) || (hasMetaSnaps && !saveSnaps())) {
      holdings = prev;
      meta = prevMeta;
      snapshots = prevSnaps;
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
    var realizedPnl = isNum(h.realizedPnl) ? h.realizedPnl : 0;
    var dividendTotal = isNum(h.dividendTotal) && h.dividendTotal > 0 ? h.dividendTotal : 0;
    var totalReturn = isNum(pnl)
      ? (pnl + realizedPnl + dividendTotal)
      : ((realizedPnl !== 0 || dividendTotal > 0) ? (realizedPnl + dividendTotal) : null);
    var totalReturnPct = isNum(totalReturn) && costVal > 0 ? (totalReturn / costVal) * 100 : null;
    return {
      ticker: info.ticker,
      name: info.name,
      currency: info.currency,
      market: h.market || s0market(info.ticker) || inferMarket(info.ticker),
      shares: h.shares,
      avgCost: h.avgCost,
      note: h.note || "",
      realizedPnl: realizedPnl,
      dividendTotal: dividendTotal,
      tradeCount: Array.isArray(h.trades) ? h.trades.length : 0,
      price: hasPrice ? info.price : null,
      dayPct: info.dayPct,
      loading: info.loading,
      clickable: info.clickable,
      quote: info.quote || null,
      costVal: costVal,
      mktVal: mktVal,
      pnl: pnl,
      pnlPct: pnlPct,
      totalReturn: totalReturn,
      totalReturnPct: totalReturnPct,
      dayPnl: dayPnl,
      weight: null,
      totalWeight: null
    };
  }

  function posSortVal(it, key) {
    if (key === "name") return String(it.name || it.ticker || "");
    if (key === "dayPnl") return isNum(it.dayPnl) ? it.dayPnl : null;
    if (key === "pnl") return isNum(it.pnl) ? it.pnl : null;
    if (key === "pnlPct") return isNum(it.pnlPct) ? it.pnlPct : null;
    if (key === "totalReturn") return isNum(it.totalReturn) ? it.totalReturn : null;
    if (key === "weight") return isNum(it.weight) ? it.weight : null;
    return isNum(it.mktVal) ? it.mktVal : it.costVal;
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
          hasDayPnl: false,
          cash: isNum(meta.cash[pos.currency]) ? meta.cash[pos.currency] : 0,
          totalRealized: isNum(meta.closedRealized[pos.currency]) ? meta.closedRealized[pos.currency] : 0,
          totalDividend: isNum(meta.closedDividends[pos.currency]) ? meta.closedDividends[pos.currency] : 0
        };
      }
      var g = byCur[pos.currency];
      g.items.push(pos);
      g.totalCost += pos.costVal;
      g.totalRealized += pos.realizedPnl;
      g.totalDividend += pos.dividendTotal;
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

    var sortKey = SORT_KEYS[meta.sortKey] ? meta.sortKey : "mktVal";
    var sortDir = meta.sortDir === 1 ? 1 : -1;

    var groups = Object.keys(byCur).sort(function (a, b) {
      var oa = a in CUR_ORDER ? CUR_ORDER[a] : 99;
      var ob = b in CUR_ORDER ? CUR_ORDER[b] : 99;
      return oa !== ob ? oa - ob : a.localeCompare(b);
    }).map(function (c) {
      var g = byCur[c];
      // 仓位占比只在已获行情的持仓之间按市值计算（合计 100%）；暂缺行情的持仓显示 —
      g.items.forEach(function (it) {
        if (g.totalMkt > 0 && isNum(it.mktVal)) it.weight = (it.mktVal / g.totalMkt) * 100;
        else it.weight = null;
      });
      g.items.sort(function (a, b) {
        var va = posSortVal(a, sortKey);
        var vb = posSortVal(b, sortKey);
        if (va === null || va === undefined) return 1;
        if (vb === null || vb === undefined) return -1;
        if (typeof va === "string") return va.localeCompare(vb, "zh-Hans") * sortDir;
        if (va !== vb) return (va - vb) * sortDir;
        var fa = isNum(a.mktVal) ? a.mktVal : a.costVal;
        var fb = isNum(b.mktVal) ? b.mktVal : b.costVal;
        return fb - fa;
      });
      // 浮盈亏只比较「已获行情持仓的市值」与「这些持仓的成本」，绝不把缺行情持仓当作 0 市值
      g.totalPnl = g.hasAnyPrice ? (g.totalMkt - g.pricedCost) : null;
      g.totalPnlPct = isNum(g.totalPnl) && g.pricedCost > 0 ? (g.totalPnl / g.pricedCost) * 100 : null;
      return g;
    });
    return groups;
  }

  function computeSummary(groups, baseCurOpt, fxOpt) {
    var baseCur = BASE_CURS.indexOf(String(baseCurOpt || meta.baseCur).toUpperCase()) >= 0
      ? String(baseCurOpt || meta.baseCur).toUpperCase()
      : "USD";
    var fx = fxOpt || getFxRates();
    var totalEquity = 0, totalPricedCost = 0, totalCash = 0, totalDayPnl = 0, totalRealized = 0, totalDividend = 0;
    var hasAnyEquity = false, hasAnyDayPnl = false, hasAnyCash = false, hasAnyRealized = false, hasAnyDividend = false;
    var missingFx = [];
    var byCurTotal = {};

    function markMissing(c) {
      if (missingFx.indexOf(c) < 0) missingFx.push(c);
    }

    // 持仓市值、成本、当日盈亏、持仓内已实现盈亏与累计分红
    (groups || []).forEach(function (g) {
      var cur = g.currency;
      if (g.hasAnyPrice) {
        var cvMkt = convertAmount(g.totalMkt, cur, baseCur, fx);
        var cvCost = convertAmount(g.pricedCost, cur, baseCur, fx);
        if (isNum(cvMkt) && isNum(cvCost)) {
          totalEquity += cvMkt;
          totalPricedCost += cvCost;
          hasAnyEquity = true;
          byCurTotal[cur] = (byCurTotal[cur] || 0) + cvMkt;
        } else {
          markMissing(cur);
        }
      }
      if (g.hasDayPnl) {
        var cvDay = convertAmount(g.totalDayPnl, cur, baseCur, fx);
        if (isNum(cvDay)) { totalDayPnl += cvDay; hasAnyDayPnl = true; }
      }
      g.items.forEach(function (it) {
        if (isNum(it.realizedPnl) && it.realizedPnl !== 0) {
          var cvR = convertAmount(it.realizedPnl, cur, baseCur, fx);
          if (isNum(cvR)) { totalRealized += cvR; hasAnyRealized = true; }
        }
        if (isNum(it.dividendTotal) && it.dividendTotal > 0) {
          var cvD = convertAmount(it.dividendTotal, cur, baseCur, fx);
          if (isNum(cvD)) { totalDividend += cvD; hasAnyDividend = true; }
        }
      });
    });

    // 各币种现金、已清仓已实现盈亏与已清仓分红
    CUR_LIST.forEach(function (c) {
      var cashVal = isNum(meta.cash[c]) ? meta.cash[c] : 0;
      if (cashVal > 0) {
        var cvCash = convertAmount(cashVal, c, baseCur, fx);
        if (isNum(cvCash)) {
          totalCash += cvCash;
          hasAnyCash = true;
          byCurTotal[c] = (byCurTotal[c] || 0) + cvCash;
        } else {
          markMissing(c);
        }
      }
      var closedR = isNum(meta.closedRealized[c]) ? meta.closedRealized[c] : 0;
      if (closedR !== 0) {
        var cvCR = convertAmount(closedR, c, baseCur, fx);
        if (isNum(cvCR)) { totalRealized += cvCR; hasAnyRealized = true; }
      }
      var closedD = isNum(meta.closedDividends[c]) ? meta.closedDividends[c] : 0;
      if (closedD > 0) {
        var cvCD = convertAmount(closedD, c, baseCur, fx);
        if (isNum(cvCD)) { totalDividend += cvCD; hasAnyDividend = true; }
      }
    });

    var totalAssets = totalEquity + totalCash;
    var hasTotal = hasAnyEquity || hasAnyCash;
    var equityRatio = hasTotal && totalAssets > 0 ? (totalEquity / totalAssets) * 100 : null;
    var cashRatio = hasTotal && totalAssets > 0 ? (totalCash / totalAssets) * 100 : null;
    var totalPnl = hasAnyEquity ? (totalEquity - totalPricedCost) : null;
    var totalPnlPct = isNum(totalPnl) && totalPricedCost > 0 ? (totalPnl / totalPricedCost) * 100 : null;

    // 计算每只持仓占全组合总资产的仓位占比 %
    if (totalAssets > 0) {
      (groups || []).forEach(function (g) {
        g.items.forEach(function (it) {
          if (isNum(it.mktVal)) {
            var cv = convertAmount(it.mktVal, g.currency, baseCur, fx);
            it.totalWeight = isNum(cv) ? (cv / totalAssets) * 100 : null;
          } else {
            it.totalWeight = null;
          }
        });
      });
    }

    var exposures = Object.keys(byCurTotal).map(function (c) {
      return {
        currency: c,
        amount: byCurTotal[c],
        ratio: totalAssets > 0 ? (byCurTotal[c] / totalAssets) * 100 : 0
      };
    }).sort(function (a, b) { return b.amount - a.amount; });

    return {
      baseCur: baseCur,
      fx: fx,
      hasTotal: hasTotal,
      totalAssets: hasTotal ? totalAssets : null,
      totalEquity: hasAnyEquity ? totalEquity : 0,
      totalCash: totalCash,
      hasAnyCash: hasAnyCash,
      hasAnyEquity: hasAnyEquity,
      equityRatio: equityRatio,
      cashRatio: cashRatio,
      totalPnl: totalPnl,
      totalPnlPct: totalPnlPct,
      totalDayPnl: hasAnyDayPnl ? totalDayPnl : null,
      totalRealized: hasAnyRealized ? totalRealized : 0,
      hasAnyRealized: hasAnyRealized,
      totalDividend: hasAnyDividend ? totalDividend : 0,
      hasAnyDividend: hasAnyDividend,
      exposures: exposures,
      missingFx: missingFx
    };
  }

  // ------------------------------------------------------------ portfolio diagnostics (market, industry, concentration, dividend yield)
  var MKT_META = {
    US:   { label: "美股", color: "var(--c1)" },
    HK:   { label: "港股", color: "var(--c2)" },
    CN:   { label: "A股",  color: "var(--c4)" },
    KR:   { label: "韩股", color: "var(--c5)" },
    CASH: { label: "现金", color: "var(--c3)" }
  };
  var IND_COLORS = ["var(--c1)", "var(--c2)", "var(--c3)", "var(--c4)", "var(--c5)", "var(--c6)"];
  var diagRef = {
    hk: null, hkLoading: false,
    cn: null, cnLoading: false,
    us: {}, usLoading: {}
  };
  var US_DIAG_TTL = 30 * 60 * 1000;

  function readSsJson(key) {
    try {
      var ss = window.sessionStorage;
      if (!ss) return null;
      var raw = ss.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function writeSsJson(key, val) {
    try {
      var ss = window.sessionStorage;
      if (ss) ss.setItem(key, JSON.stringify(val));
    } catch (e) {}
  }

  function loadUsDiagCache() {
    var obj = readSsJson(SS_US_DIAG_KEY);
    if (!obj || typeof obj !== "object") return;
    var now = Date.now();
    Object.keys(obj).forEach(function (tk) {
      var it = obj[tk];
      if (it && typeof it === "object" && isNum(it.ts) && (now - it.ts) < US_DIAG_TTL) {
        if (!diagRef.us[tk]) diagRef.us[tk] = it;
      }
    });
  }
  loadUsDiagCache();

  function fetchEmUsDiag(ticker) {
    var tk = normTicker(ticker);
    if (!tk || typeof fetch !== "function") return;
    if (diagRef.usLoading[tk]) return;
    var cached = diagRef.us[tk];
    if (cached && isNum(cached.ts) && (Date.now() - cached.ts) < US_DIAG_TTL) return;
    diagRef.usLoading[tk] = true;
    var emCode = tk.replace(/-/g, ".");
    var base = "https://datacenter.eastmoney.com/securities/api/data/v1/get?pageNumber=1&pageSize=1&source=SECURITIES&client=PC";
    var filt = encodeURIComponent('(SECURITY_CODE="' + emCode + '")');
    var uOrg = base + "&reportName=RPT_USF10_INFO_ORGPROFILE&columns=SECURITY_CODE,BELONG_INDUSTRY&filter=" + filt;
    var uMain = base + "&reportName=RPT_USF10_DATA_MAININDICATOR&columns=SECURITY_CODE,REPORT_DATE,DIVIDEND_RATE&sortColumns=REPORT_DATE&sortTypes=-1&filter=" + filt;

    function getOne(url) {
      var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      var timer = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 8000) : null;
      return fetch(url, ctrl ? { signal: ctrl.signal } : undefined)
        .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
        .then(function (j) {
          if (timer) clearTimeout(timer);
          return j && j.result && Array.isArray(j.result.data) && j.result.data[0] ? j.result.data[0] : null;
        })
        .catch(function () {
          if (timer) clearTimeout(timer);
          return null;
        });
    }

    Promise.all([getOne(uOrg), getOne(uMain)]).then(function (res) {
      var org = res[0], main = res[1];
      var ind = org && typeof org.BELONG_INDUSTRY === "string" ? org.BELONG_INDUSTRY.trim() : "";
      var drRaw = main && main.DIVIDEND_RATE !== undefined && main.DIVIDEND_RATE !== null ? Number(main.DIVIDEND_RATE) : null;
      var divRate = isNum(drRaw) && drRaw > 0 && drRaw < 50 ? Math.round(drRaw * 100) / 100 : null;
      diagRef.us[tk] = { ind: ind, divRate: divRate, ts: Date.now() };
      diagRef.usLoading[tk] = false;
      if (ind || isNum(divRate)) {
        var persist = readSsJson(SS_US_DIAG_KEY) || {};
        persist[tk] = diagRef.us[tk];
        writeSsJson(SS_US_DIAG_KEY, persist);
        if (window.StockDash && window.StockDash.state && (window.StockDash.state.view === "overview" || window.StockDash.state.tab === "overview") && typeof window.StockDash.render === "function") {
          window.StockDash.render();
        }
      }
    }).catch(function () {
      diagRef.usLoading[tk] = false;
    });
  }

  function ensureDiagRef(groups) {
    if (typeof fetch !== "function") return;
    var needHk = false, needCn = false, usTickers = [];
    (groups || []).forEach(function (g) {
      g.items.forEach(function (it) {
        if (it.market === "HK") needHk = true;
        else if (it.market === "CN") needCn = true;
        else if (it.market === "US" && usTickers.indexOf(it.ticker) < 0) usTickers.push(it.ticker);
      });
    });
    function fetchFile(url, key, loadingKey, parseRow) {
      if (diagRef[key] || diagRef[loadingKey]) return;
      diagRef[loadingKey] = true;
      var SD = window.StockDash;
      var p = (SD && typeof SD.fetchJson === "function")
        ? SD.fetchJson(url)
        : fetch(url, { cache: "no-cache" }).then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); });
      p.then(function (doc) {
        var map = {};
        ((doc && doc.rows) || []).forEach(function (r) {
          var parsed = parseRow(r);
          if (parsed && parsed.sym) map[parsed.sym] = parsed;
        });
        diagRef[key] = map;
        diagRef[loadingKey] = false;
        if (window.StockDash && window.StockDash.state && (window.StockDash.state.view === "overview" || window.StockDash.state.tab === "overview") && typeof window.StockDash.render === "function") {
          window.StockDash.render();
        }
      }).catch(function () {
        diagRef[key] = {};
        diagRef[loadingKey] = false;
      });
    }
    if (needHk) {
      fetchFile("data/hk_screener.json", "hk", "hkLoading", function (r) {
        if (!Array.isArray(r) || !r[0]) return null;
        var ind = typeof r[20] === "string" ? r[20].trim() : "";
        var divRate = isNum(r[22]) && r[22] > 0 && r[22] < 50 ? r[22] : null;
        return { sym: normTicker(r[0]), ind: ind, divRate: divRate };
      });
    }
    if (needCn) {
      fetchFile("data/cn_screener.json", "cn", "cnLoading", function (r) {
        if (!Array.isArray(r) || !r[0]) return null;
        var ind = typeof r[21] === "string" ? r[21].trim() : "";
        return { sym: normTicker(r[0]), ind: ind, divRate: null };
      });
    }
    if (usTickers.length) {
      var scUs = readSsJson("stockdash.screener.us.ext.v1");
      var fetched = 0;
      usTickers.forEach(function (tk) {
        if (fetched >= 15) return;
        var scHit = scUs && scUs[tk];
        if (scHit && scHit.status === "ok" && (scHit.industry || isNum(scHit.divRate))) return;
        if (diagRef.us[tk] && isNum(diagRef.us[tk].ts) && (Date.now() - diagRef.us[tk].ts) < US_DIAG_TTL) return;
        fetched++;
        fetchEmUsDiag(tk);
      });
    }
  }

  function lookupDiagMeta(it) {
    var tk = normTicker(it.ticker);
    var ref = null;
    if (it.market === "HK" && diagRef.hk) {
      ref = diagRef.hk[tk] || null;
      if (!ref && /^\d+\.HK$/.test(tk)) {
        var digits = tk.replace(/\.HK$/, "").replace(/^0+/, "") || "0";
        var pad4 = ("0000" + digits).slice(-4) + ".HK";
        var pad5 = ("00000" + digits).slice(-5) + ".HK";
        ref = diagRef.hk[pad4] || diagRef.hk[pad5] || null;
      }
    } else if (it.market === "CN" && diagRef.cn) {
      ref = diagRef.cn[tk] || diagRef.cn[tk.replace(/\.SH$/, ".SS")] || diagRef.cn[tk.replace(/\.SS$/, ".SH")] || null;
    } else if (it.market === "US") {
      ref = diagRef.us[tk] || null;
    }
    var ind = (ref && typeof ref.ind === "string") ? ref.ind.trim() : "";
    var divRate = (ref && isNum(ref.divRate) && ref.divRate > 0) ? ref.divRate : null;
    // 复用筛选器 sessionStorage 缓存（美股行业/股息、A 股近 12 月每股派息、港股 F10）
    if (it.market === "US" && (!ind || !isNum(divRate))) {
      var scUs = readSsJson("stockdash.screener.us.ext.v1");
      var uHit = scUs && scUs[tk];
      if (uHit && uHit.status === "ok") {
        if (!ind && typeof uHit.industry === "string" && uHit.industry.trim()) ind = uHit.industry.trim();
        if (!isNum(divRate) && isNum(uHit.divRate) && uHit.divRate > 0 && uHit.divRate < 50) divRate = uHit.divRate;
      }
    } else if (it.market === "CN" && !isNum(divRate) && isNum(it.price) && it.price > 0) {
      var scCn = readSsJson("stockdash.screener.cn.ext.v1");
      var cHit = scCn && (scCn[tk] || scCn[tk.replace(/\.SH$/, ".SS")] || scCn[tk.replace(/\.SS$/, ".SH")]);
      if (cHit && cHit.status === "ok" && isNum(cHit.ttmDivPerShare) && cHit.ttmDivPerShare > 0 && !cHit.ttmHasBonusShare) {
        var calcYield = (cHit.ttmDivPerShare / it.price) * 100;
        if (isNum(calcYield) && calcYield > 0 && calcYield < 50) divRate = Math.round(calcYield * 100) / 100;
      }
    } else if (it.market === "HK" && (!ind || !isNum(divRate))) {
      var scHk = readSsJson("stockdash.screener.hk.ext.v1");
      var hHit = scHk && scHk[tk];
      if (hHit && hHit.status === "ok") {
        if (!ind && typeof hHit.industry === "string" && hHit.industry.trim()) ind = hHit.industry.trim();
        if (!isNum(divRate) && isNum(hHit.divRate) && hHit.divRate > 0 && hHit.divRate < 50) divRate = hHit.divRate;
      }
    }
    if (!ind && window.StockDash && window.StockDash.findStock) {
      var st = window.StockDash.findStock(tk);
      if (st && st.sector) ind = String(st.sector).trim();
    }
    return { ind: ind, divRate: divRate };
  }

  function computeDiagnostics(groups, sum, refOverride) {
    if (!sum || !sum.hasTotal || !(sum.totalAssets > 0)) return null;
    var baseCur = sum.baseCur;
    var fx = sum.fx;
    var totalAssets = sum.totalAssets;
    var totalEquity = sum.totalEquity || 0;

    var mktMap = {};
    var indMap = {};
    var equityList = [];
    var indCoveredCount = 0;
    var yieldCoveredCount = 0;
    var yieldCoveredMkt = 0;
    var estAnnualDiv = 0;

    (groups || []).forEach(function (g) {
      g.items.forEach(function (it) {
        if (!isNum(it.mktVal) || it.mktVal <= 0) return;
        var cv = convertAmount(it.mktVal, g.currency, baseCur, fx);
        if (!isNum(cv) || cv <= 0) return;
        var mk = MKT_META[it.market] ? it.market : "US";
        mktMap[mk] = (mktMap[mk] || 0) + cv;
        var dm = (refOverride && refOverride[it.ticker]) ? refOverride[it.ticker] : lookupDiagMeta(it);
        var ind = (dm && dm.ind) ? String(dm.ind).trim() : "";
        if (ind) {
          indCoveredCount++;
          indMap[ind] = (indMap[ind] || 0) + cv;
        } else {
          indMap["未分类"] = (indMap["未分类"] || 0) + cv;
        }
        if (dm && isNum(dm.divRate) && dm.divRate > 0 && dm.divRate < 50) {
          yieldCoveredCount++;
          yieldCoveredMkt += cv;
          estAnnualDiv += cv * (dm.divRate / 100);
        }
        equityList.push({
          ticker: it.ticker,
          name: it.name,
          market: mk,
          amount: cv,
          assetPct: (cv / totalAssets) * 100,
          equityPct: totalEquity > 0 ? (cv / totalEquity) * 100 : 0
        });
      });
    });

    if (sum.totalCash > 0) mktMap.CASH = (mktMap.CASH || 0) + sum.totalCash;
    equityList.sort(function (a, b) { return b.amount - a.amount; });

    var markets = Object.keys(mktMap).map(function (k) {
      var m = MKT_META[k] || { label: k, color: "var(--accent)" };
      return {
        id: k,
        label: m.label,
        color: m.color,
        amount: mktMap[k],
        ratio: (mktMap[k] / totalAssets) * 100
      };
    }).sort(function (a, b) { return b.amount - a.amount; });

    var industries = [];
    if (indCoveredCount > 0 && totalEquity > 0) {
      var rawInds = Object.keys(indMap).map(function (k) {
        return { name: k, amount: indMap[k], ratio: (indMap[k] / totalEquity) * 100 };
      }).sort(function (a, b) {
        if (a.name === "未分类") return 1;
        if (b.name === "未分类") return -1;
        return b.amount - a.amount;
      });
      if (rawInds.length > 6) {
        var top5 = rawInds.slice(0, 5);
        var restAmt = rawInds.slice(5).reduce(function (acc, x) { return acc + x.amount; }, 0);
        top5.push({ name: "其他/未分类", amount: restAmt, ratio: (restAmt / totalEquity) * 100 });
        industries = top5;
      } else {
        industries = rawInds;
      }
    }

    var top1 = equityList[0] || null;
    var top3Pct = equityList.slice(0, 3).reduce(function (acc, x) { return acc + x.assetPct; }, 0);
    var hhi = 0;
    equityList.forEach(function (x) {
      var w = x.equityPct / 100;
      hhi += w * w;
    });
    var effectiveN = hhi > 0 ? (1 / hhi) : 0;

    var alerts = [];
    if (top1 && equityList.length >= 2 && top1.assetPct > 25) {
      alerts.push({
        level: top1.assetPct > 40 ? "high" : "warn",
        text: "单股集中偏高：" + top1.name + "（" + top1.ticker + "）占总资产 " + top1.assetPct.toFixed(1) + "%"
      });
    }
    if (equityList.length >= 4 && top3Pct > 65) {
      alerts.push({
        level: "warn",
        text: "前三大重仓合计占总资产 " + top3Pct.toFixed(1) + "%，组合分散度偏低"
      });
    }
    if (equityList.length >= 2 && totalEquity > 0) {
      Object.keys(mktMap).forEach(function (mk) {
        if (mk === "CASH") return;
        var eqShare = (mktMap[mk] / totalEquity) * 100;
        if (eqShare > 80) {
          alerts.push({
            level: "info",
            text: "单一市场暴露：" + (MKT_META[mk] ? MKT_META[mk].label : mk) + "占股票仓位 " + eqShare.toFixed(1) + "%"
          });
        }
      });
    }

    var weightedYield = yieldCoveredMkt > 0 ? (estAnnualDiv / yieldCoveredMkt) * 100 : null;
    var portfolioYield = totalAssets > 0 && estAnnualDiv > 0 ? (estAnnualDiv / totalAssets) * 100 : null;

    return {
      baseCur: baseCur,
      equityCount: equityList.length,
      markets: markets,
      industries: industries,
      indCoveredCount: indCoveredCount,
      top1: top1,
      top3Pct: top3Pct,
      effectiveN: effectiveN,
      alerts: alerts,
      yieldCoveredCount: yieldCoveredCount,
      estAnnualDiv: yieldCoveredCount > 0 ? estAnnualDiv : null,
      weightedYield: weightedYield,
      portfolioYield: portfolioYield,
      recordedDividend: sum.hasAnyDividend ? sum.totalDividend : 0
    };
  }

  function renderDiagnosticsCard(groups, sum) {
    var diag = computeDiagnostics(groups, sum);
    if (!diag) return "";
    var cur = diag.baseCur;
    var collapsed = !!meta.diagCollapsed;
    var warnCnt = diag.alerts.filter(function (a) { return a.level === "high" || a.level === "warn"; }).length;
    var badgeTxt = warnCnt ? (warnCnt + " 项集中提示") : (diag.equityCount ? ("有效持仓 " + diag.effectiveN.toFixed(1) + " 只") : "纯现金");

    var head = '<div class="pf-curve-head">' +
      '<div class="pf-curve-title-grp">' +
        '<span class="pf-curve-title">组合结构诊断与股息</span>' +
        '<span class="pf-curve-badge' + (warnCnt ? " is-warn" : "") + '">' + esc(badgeTxt) + "</span>" +
        '<button type="button" class="btn pf-btn-sm" data-pf-toggle-diag="1" aria-expanded="' + (!collapsed) + '">' +
          (collapsed ? "展开" : "收起") +
        "</button>" +
      "</div>" +
      '<div class="pf-curve-tools">' +
        '<button type="button" class="btn pf-btn-sm" data-pf-div-open="1">+ 记一笔分红</button>' +
      "</div>" +
    "</div>";

    if (collapsed) {
      var mini = '<div class="pf-curve-mini muted small">' +
        (diag.top1 ? ("最大重仓 " + esc(diag.top1.name) + " <b>" + diag.top1.assetPct.toFixed(1) + "%</b> · 前三合计 <b>" + diag.top3Pct.toFixed(1) + "%</b>") : "当前无股票持仓") +
        (diag.recordedDividend > 0 ? (" · 累计实收分红 <b>" + esc(fmtMoney(diag.recordedDividend, cur)) + "</b>") : "") +
        (isNum(diag.estAnnualDiv) ? (" · 估算年股息 <b>" + esc(fmtMoney(diag.estAnnualDiv, cur)) + "</b>") : "") +
      "</div>";
      return '<div class="pf-diag-card is-collapsed" id="pf-diag-card">' + head + mini + "</div>";
    }

    // 1. 市场分布条
    var mktBar = '<div class="pf-alloc">' +
      '<div class="pf-alloc-head"><span>市场配置分布（股票 + 现金）</span><span class="pf-exp-legend">' +
        diag.markets.map(function (m) {
          return '<span><i style="background:' + m.color + '"></i>' + esc(m.label) + " <b>" + m.ratio.toFixed(1) + "%</b></span>";
        }).join("") +
      "</span></div>" +
      '<div class="pf-stack-bar">' +
        diag.markets.map(function (m) {
          return '<i style="width:' + Math.max(0, Math.min(100, m.ratio)).toFixed(1) + "%;background:" + m.color + '"></i>';
        }).join("") +
      "</div>" +
    "</div>";

    // 2. 行业分布条（仅当至少 1 只持仓有真实行业归属时展示）
    var indBar = diag.industries.length ? (
      '<div class="pf-alloc">' +
        '<div class="pf-alloc-head"><span>行业分布（占股票仓位 · 已识别 ' + diag.indCoveredCount + "/" + diag.equityCount + ' 只）</span><span class="pf-exp-legend">' +
          diag.industries.map(function (ind, idx) {
            var col = IND_COLORS[idx % IND_COLORS.length];
            return '<span><i style="background:' + col + '"></i>' + esc(ind.name) + " <b>" + ind.ratio.toFixed(1) + "%</b></span>";
          }).join("") +
        "</span></div>" +
        '<div class="pf-stack-bar">' +
          diag.industries.map(function (ind, idx) {
            var col = IND_COLORS[idx % IND_COLORS.length];
            return '<i style="width:' + Math.max(0, Math.min(100, ind.ratio)).toFixed(1) + "%;background:" + col + '"></i>';
          }).join("") +
        "</div>" +
      "</div>"
    ) : "";

    // 3. 集中度与股息 KPI
    var yieldDetail = [];
    if (isNum(diag.weightedYield)) yieldDetail.push("覆盖加权 " + diag.weightedYield.toFixed(2) + "%");
    if (isNum(diag.portfolioYield)) yieldDetail.push("全组合 " + diag.portfolioYield.toFixed(2) + "%");
    var kpis = '<div class="pf-diag-kpis">' +
      '<div><span class="pf-mk">最大单股仓位</span><b class="pf-mv">' +
        (diag.top1 ? (esc(diag.top1.name) + " " + diag.top1.assetPct.toFixed(1) + "%") : "—") +
      "</b></div>" +
      '<div><span class="pf-mk">前三大重仓占比</span><b class="pf-mv">' +
        (diag.equityCount ? (diag.top3Pct.toFixed(1) + "%") : "—") +
      "</b></div>" +
      '<div><span class="pf-mk">有效分散持仓数</span><b class="pf-mv">' +
        (diag.equityCount ? (diag.effectiveN.toFixed(1) + " / " + diag.equityCount + " 只") : "—") +
      "</b></div>" +
      '<div><span class="pf-mk">累计实收现金分红</span><b class="pf-mv ' + (diag.recordedDividend > 0 ? "up" : "") + '">' +
        (diag.recordedDividend > 0 ? esc(fmtMoney(diag.recordedDividend, cur)) : "暂未记账") +
      "</b></div>" +
      (isNum(diag.estAnnualDiv)
        ? ('<div><span class="pf-mk">年度预期股息（已覆 ' + diag.yieldCoveredCount + "/" + diag.equityCount + ' 只）</span><b class="pf-mv">' +
            esc(fmtMoney(diag.estAnnualDiv, cur)) +
            (yieldDetail.length ? (' <span class="muted small">(' + esc(yieldDetail.join(" · ")) + ')</span>') : "") +
          "</b></div>")
        : "") +
    "</div>";

    var alertsHtml = diag.alerts.length ? (
      '<div class="pf-diag-alerts">' + diag.alerts.map(function (a) {
        return '<div class="pf-diag-alert is-' + esc(a.level) + '">' + esc(a.text) + "</div>";
      }).join("") + "</div>"
    ) : (diag.equityCount >= 2 ? '<div class="pf-diag-ok muted small">持仓分散度正常：未触发单股超 25% 或前三超 65% 的集中度提醒。</div>' : "");

    var foot = '<div class="pf-agg-foot muted small">结构分布按当前参考汇率折算；行业与预期股息率采信港/A 股筛选索引、美股 F10 及筛选器缓存，未覆盖标的不作估算；实收现金分红按你记录的税后到账流水累计。</div>';

    return '<div class="pf-diag-card" id="pf-diag-card">' +
      head +
      '<div class="pf-alloc-grid">' + mktBar + indBar + "</div>" +
      kpis +
      alertsHtml +
      foot +
    "</div>";
  }

  // ------------------------------------------------------------ equity curve & benchmark
  var BENCH_TTL = 5 * 60 * 1000;
  var benchCache = {}; // { [benchId]: { ts, bars, loading, error } }
  var lastRenderedCurve = null;

  function parseTencentBars(json) {
    if (!json || typeof json !== "object" || !json.data || typeof json.data !== "object") return [];
    var keys = Object.keys(json.data);
    for (var i = 0; i < keys.length; i++) {
      var entry = json.data[keys[i]];
      if (!entry || typeof entry !== "object") continue;
      var arr = entry.qfqday || entry.day || entry.hfqday;
      if (!Array.isArray(arr) || !arr.length) continue;
      var out = [];
      for (var j = 0; j < arr.length; j++) {
        var row = arr[j];
        if (!Array.isArray(row) || row.length < 3) continue;
        var d = String(row[0] || "").trim().slice(0, 10);
        var close = Number(row[2]);
        if (/^\d{4}-\d{2}-\d{2}$/.test(d) && isNum(close) && close > 0) {
          out.push({ date: d, close: close });
        }
      }
      if (out.length) {
        out.sort(function (a, b) { return a.date.localeCompare(b.date); });
        return out;
      }
    }
    return [];
  }

  function fetchBenchmarkBars(benchId) {
    var b = BENCH_MAP[benchId];
    if (!b || !b.url || typeof fetch !== "function") return;
    var cur = benchCache[benchId];
    var now = Date.now();
    if (cur && cur.loading) return;
    if (cur && Array.isArray(cur.bars) && cur.bars.length && (now - cur.ts) < BENCH_TTL) return;

    benchCache[benchId] = { ts: now, bars: cur && cur.bars ? cur.bars : [], loading: true, error: "" };
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 9000) : null;

    fetch(b.url, ctrl ? { signal: ctrl.signal } : undefined)
      .then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      })
      .then(function (json) {
        if (timer) clearTimeout(timer);
        var bars = parseTencentBars(json);
        if (!bars.length) throw new Error("空数据");
        benchCache[benchId] = { ts: Date.now(), bars: bars, loading: false, error: "" };
        if (window.StockDash && window.StockDash.state && (window.StockDash.state.view === "overview" || window.StockDash.state.tab === "overview") && typeof window.StockDash.render === "function") {
          window.StockDash.render();
        }
      })
      .catch(function () {
        if (timer) clearTimeout(timer);
        var prevBars = benchCache[benchId] && benchCache[benchId].bars ? benchCache[benchId].bars : [];
        benchCache[benchId] = { ts: Date.now(), bars: prevBars, loading: false, error: "基准行情暂不可用" };
        if (window.StockDash && window.StockDash.state && (window.StockDash.state.view === "overview" || window.StockDash.state.tab === "overview") && typeof window.StockDash.render === "function") {
          window.StockDash.render();
        }
      });
  }

  function dateDiffDays(ymdA, ymdB) {
    var ta = Date.parse(ymdA + "T00:00:00Z");
    var tb = Date.parse(ymdB + "T00:00:00Z");
    if (!isNum(ta) || !isNum(tb)) return 9999;
    return Math.round((ta - tb) / 86400000);
  }

  function shiftYmd(ymd, deltaDays) {
    var t = Date.parse(ymd + "T00:00:00Z");
    if (!isNum(t)) return "";
    return new Date(t + deltaDays * 86400000).toISOString().slice(0, 10);
  }

  function filterSnapshotsByRange(cleanList, rangeId) {
    var r = String(rangeId || "ALL").toUpperCase();
    var cfg = CURVE_RANGE_MAP[r];
    if (!cfg || r === "ALL" || !cleanList.length) return cleanList;
    var anchor = cleanList[cleanList.length - 1].date;
    var cutoff = cfg.ytd ? (anchor.slice(0, 4) + "-01-01") : shiftYmd(anchor, -cfg.days);
    if (!cutoff) return cleanList;
    return cleanList.filter(function (s) { return s.date >= cutoff; });
  }

  function findBenchClose(sortedBars, targetDate) {
    if (!Array.isArray(sortedBars) || !sortedBars.length) return null;
    var lo = 0, hi = sortedBars.length - 1, idx = -1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (sortedBars[mid].date <= targetDate) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (idx < 0) return null;
    var bar = sortedBars[idx];
    var gap = dateDiffDays(targetDate, bar.date);
    if (gap < 0 || gap > 7) return null;
    return isNum(bar.close) && bar.close > 0 ? bar.close : null;
  }

  function buildEquityCurve(snapList, benchBars, rangeIdOpt) {
    var cleanAll = sanitizeSnapshotsList(snapList || []);
    var rangeId = CURVE_RANGE_MAP[String(rangeIdOpt || "ALL").toUpperCase()] ? String(rangeIdOpt || "ALL").toUpperCase() : "ALL";
    var clean = filterSnapshotsByRange(cleanAll, rangeId);
    if (!clean.length) {
      return { points: [], useUsd: false, count: 0, totalSnapshots: cleanAll.length, range: rangeId, startDate: "", endDate: "", benchAlignedFrom: "", portReturn: null, benchReturn: null, alpha: null, maxDrawdown: null, hasBench: false };
    }
    var useUsd = clean.every(function (s) { return isNum(s.usdAssets) && s.usdAssets > 0; });
    var sortedBench = Array.isArray(benchBars) && benchBars.length
      ? benchBars.filter(function (b) { return b && /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || "")) && isNum(Number(b.close)) && Number(b.close) > 0; })
          .map(function (b) { return { date: String(b.date).slice(0, 10), close: Number(b.close) }; })
          .sort(function (a, b) { return a.date.localeCompare(b.date); })
      : [];

    var baseVal = useUsd ? clean[0].usdAssets : clean[0].totalAssets;
    var benchStartIdx = -1;
    var baseBench = null;
    if (sortedBench.length) {
      for (var bi = 0; bi < clean.length; bi++) {
        var candidate = findBenchClose(sortedBench, clean[bi].date);
        if (isNum(candidate)) {
          benchStartIdx = bi;
          baseBench = candidate;
          break;
        }
      }
    }
    var benchAlignedFrom = benchStartIdx >= 0 ? clean[benchStartIdx].date : "";
    var peak = baseVal;
    var maxDd = 0;
    var hasBench = false;

    var points = clean.map(function (s, idx) {
      var val = useUsd ? s.usdAssets : s.totalAssets;
      var portPct = baseVal > 0 ? ((val / baseVal) - 1) * 100 : 0;
      if (val > peak) peak = val;
      var dd = peak > 0 ? ((val - peak) / peak) * 100 : 0;
      if (dd < maxDd) maxDd = dd;
      var bc = (isNum(baseBench) && idx >= benchStartIdx) ? findBenchClose(sortedBench, s.date) : null;
      var bPct = isNum(baseBench) && isNum(bc) ? ((bc / baseBench) - 1) * 100 : null;
      if (isNum(bPct)) hasBench = true;
      return {
        date: s.date,
        baseCur: s.baseCur,
        totalAssets: s.totalAssets,
        usdAssets: s.usdAssets,
        totalEquity: isNum(s.totalEquity) ? s.totalEquity : null,
        totalCash: isNum(s.totalCash) ? s.totalCash : null,
        totalPnl: isNum(s.totalPnl) ? s.totalPnl : null,
        val: val,
        portPct: portPct,
        benchPct: bPct,
        benchClose: bc,
        manual: !!s.manual
      };
    });

    var last = points[points.length - 1];
    var portRet = points.length >= 2 ? last.portPct : 0;
    var benchRet = points.length >= 2 && isNum(last.benchPct) ? last.benchPct : null;
    var alpha = null;
    if (points.length >= 2 && isNum(benchRet)) {
      if (benchStartIdx === 0) {
        alpha = portRet - benchRet;
      } else if (benchStartIdx > 0 && points[benchStartIdx].val > 0) {
        var portOverBench = ((last.val / points[benchStartIdx].val) - 1) * 100;
        alpha = portOverBench - benchRet;
      }
    }

    return {
      points: points,
      useUsd: useUsd,
      count: points.length,
      totalSnapshots: cleanAll.length,
      range: rangeId,
      startDate: points[0].date,
      endDate: last.date,
      benchAlignedFrom: benchAlignedFrom,
      portReturn: points.length >= 2 ? portRet : null,
      benchReturn: benchRet,
      alpha: alpha,
      maxDrawdown: points.length >= 2 ? maxDd : null,
      hasBench: hasBench && points.length >= 2
    };
  }

  function formatCurveReadout(pt, benchLabel, baseCur, fx) {
    if (!pt) return "";
    var dispVal = pt.totalAssets;
    var dispCur = pt.baseCur;
    var scale = 1;
    if (baseCur && baseCur !== pt.baseCur) {
      var cv = isNum(pt.usdAssets) ? convertAmount(pt.usdAssets, "USD", baseCur, fx) : convertAmount(pt.totalAssets, pt.baseCur, baseCur, fx);
      if (isNum(cv) && pt.totalAssets > 0) { scale = cv / pt.totalAssets; dispVal = cv; dispCur = baseCur; }
    }
    var h = '<span class="pf-cr-date">' + esc(pt.date) + (pt.manual ? ' <em class="pf-snap-tag">手动</em>' : "") + "</span>" +
      '<span>总资产 <b>' + esc(fmtMoney(dispVal, dispCur)) + "</b></span>" +
      '<span>组合 <b class="' + pctClass(pt.portPct) + '">' + esc(fmtPct(pt.portPct)) + "</b></span>";
    if (isNum(pt.totalEquity) && isNum(pt.totalCash)) {
      h += '<span class="muted">股票 <b>' + esc(fmtMoney(pt.totalEquity * scale, dispCur)) + '</b> · 现金 <b>' + esc(fmtMoney(pt.totalCash * scale, dispCur)) + "</b></span>";
    }
    if (benchLabel && isNum(pt.benchPct)) {
      var a = pt.portPct - pt.benchPct;
      h += '<span>' + esc(benchLabel) + ' <b class="' + pctClass(pt.benchPct) + '">' + esc(fmtPct(pt.benchPct)) + "</b></span>" +
        '<span>超额 <b class="' + pctClass(a) + '">' + esc(fmtPct(a)) + "</b></span>";
    }
    return h;
  }

  function renderEquityCurveCard(sum) {
    if (!sum || (!sum.hasTotal && !snapshots.length)) {
      lastRenderedCurve = null;
      return "";
    }
    var benchId = BENCH_MAP[meta.bench] ? meta.bench : "NONE";
    var benchInfo = BENCH_MAP[benchId];
    var rangeId = CURVE_RANGE_MAP[meta.curveRange] ? meta.curveRange : "ALL";
    var bState = benchId !== "NONE" ? (benchCache[benchId] || null) : null;
    var benchBars = bState && Array.isArray(bState.bars) ? bState.bars : [];
    var curve = buildEquityCurve(snapshots, benchId !== "NONE" ? benchBars : [], rangeId);

    var rangeSeg = '<div class="seg pf-bench-seg" role="group" aria-label="净值区间">' + CURVE_RANGES.map(function (r) {
      return '<button type="button" data-pf-curve-range="' + r.id + '" aria-pressed="' + (r.id === rangeId) + '">' + esc(r.label) + "</button>";
    }).join("") + "</div>";

    var benchSeg = '<div class="seg pf-bench-seg" role="group" aria-label="基准指数对比">' + BENCH_LIST.map(function (b) {
      return '<button type="button" data-pf-bench="' + b.id + '" aria-pressed="' + (b.id === benchId) + '">' + esc(b.label) + "</button>";
    }).join("") + "</div>";

    var badgeCount = snapshots.length;
    var headHtml = '<div class="pf-curve-head">' +
      '<div class="pf-curve-title-grp">' +
        '<span class="pf-curve-title">组合净值曲线</span>' +
        '<span class="pf-curve-badge">' + (badgeCount ? ("已记录 " + badgeCount + " 天") : "待记录") + "</span>" +
        '<button type="button" class="btn pf-btn-sm" data-pf-toggle-curve="1" aria-expanded="' + (!meta.curveCollapsed) + '">' +
          (meta.curveCollapsed ? "展开" : "收起") +
        "</button>" +
      "</div>" +
      '<div class="pf-curve-tools">' +
        rangeSeg +
        benchSeg +
        '<button type="button" class="btn pf-btn-sm" data-pf-snaps="1">补录 / 管理快照</button>' +
      "</div>" +
    "</div>";

    if (meta.curveCollapsed) {
      lastRenderedCurve = null;
      var mini = curve.count >= 2
        ? ('<div class="pf-curve-mini muted small">区间 ' + esc(curve.startDate) + " ~ " + esc(curve.endDate) +
           ' · 组合 <b class="' + pctClass(curve.portReturn) + '">' + esc(fmtPct(curve.portReturn)) + "</b>" +
           (isNum(curve.alpha) ? (' · 超额 ' + esc(benchInfo.label) + ' <b class="' + pctClass(curve.alpha) + '">' + esc(fmtPct(curve.alpha)) + "</b>") : "") +
           ' · 最大回撤 <b class="' + (curve.maxDrawdown < 0 ? "down" : "") + '">' + esc(fmtPct(curve.maxDrawdown)) + "</b></div>")
        : '<div class="pf-curve-mini muted small">当前记录 ' + badgeCount + " 天快照，满 2 天即可绘制净值曲线。</div>";
      return '<div class="pf-curve-card is-collapsed" id="pf-curve-card">' + headHtml + mini + "</div>";
    }

    if (curve.count < 2) {
      lastRenderedCurve = null;
      var curSnap = curve.points[0] || snapshots[snapshots.length - 1] || null;
      var tip = (snapshots.length >= 2 && rangeId !== "ALL")
        ? ("当前筛选区间（" + esc(CURVE_RANGE_MAP[rangeId].label) + "）内仅包含 " + curve.count + " 天快照，暂不足 2 点绘图；可切换到「全部」查看全部 " + snapshots.length + " 天历史曲线。")
        : curSnap
        ? ("已自动保存 " + esc(curSnap.date) + " 快照（" + esc(fmtMoney(curSnap.totalAssets, curSnap.baseCur)) + "）。后续每日打开总览将自动追加净值点，满 2 天后自动绘制曲线并叠加基准对比；也可以现在点击「补录 / 管理快照」补充历史日期资产立即查看。")
        : "录入持仓或现金并获得行情后，将自动记录每日总资产快照；也可点击「补录 / 管理快照」手动录入历史资产净值。";
      return '<div class="pf-curve-card" id="pf-curve-card">' +
        headHtml +
        '<div class="pf-curve-empty muted small">' + tip + "</div>" +
      "</div>";
    }

    // SVG dimensions
    var W = 720, H = 216, PL = 54, PR = 16, PT = 16, PB = 26;
    var plotW = W - PL - PR;
    var plotH = H - PT - PB;
    var pts = curve.points;
    var minY = 0, maxY = 0;
    pts.forEach(function (p) {
      if (p.portPct < minY) minY = p.portPct;
      if (p.portPct > maxY) maxY = p.portPct;
      if (isNum(p.benchPct)) {
        if (p.benchPct < minY) minY = p.benchPct;
        if (p.benchPct > maxY) maxY = p.benchPct;
      }
    });
    var spanY = maxY - minY;
    var padY = spanY < 1 ? 1.5 : spanY * 0.14;
    var yLo = minY - padY;
    var yHi = maxY + padY;
    var yRange = (yHi - yLo) || 1;

    var tsArr = pts.map(function (p) { return Date.parse(p.date + "T00:00:00Z"); });
    var tMin = tsArr[0];
    var tMax = tsArr[tsArr.length - 1];
    var useTimeAxis = isNum(tMin) && isNum(tMax) && tMax > tMin;
    function xOf(i) {
      if (pts.length <= 1) return PL + plotW / 2;
      if (useTimeAxis && isNum(tsArr[i])) return PL + ((tsArr[i] - tMin) / (tMax - tMin)) * plotW;
      return PL + (i / (pts.length - 1)) * plotW;
    }
    function yOf(v) { return PT + ((yHi - v) / yRange) * plotH; }

    var coords = pts.map(function (p, i) {
      return {
        x: xOf(i),
        py: yOf(p.portPct),
        by: isNum(p.benchPct) ? yOf(p.benchPct) : null
      };
    });

    var portPath = coords.map(function (c, i) {
      return (i === 0 ? "M" : "L") + c.x.toFixed(1) + "," + c.py.toFixed(1);
    }).join(" ");
    var yZero = yOf(0);
    var areaPath = portPath +
      " L" + coords[coords.length - 1].x.toFixed(1) + "," + (PT + plotH).toFixed(1) +
      " L" + coords[0].x.toFixed(1) + "," + (PT + plotH).toFixed(1) + " Z";

    var benchPath = "";
    var benchSegOpen = false;
    coords.forEach(function (c) {
      if (isNum(c.by)) {
        benchPath += (benchSegOpen ? " L" : "M") + c.x.toFixed(1) + "," + c.by.toFixed(1);
        benchSegOpen = true;
      } else {
        benchSegOpen = false;
      }
    });

    // Y gridlines (4 ticks)
    var gridHtml = "";
    for (var g = 0; g <= 3; g++) {
      var gv = yHi - (g / 3) * yRange;
      var gy = yOf(gv);
      gridHtml += '<line x1="' + PL + '" y1="' + gy.toFixed(1) + '" x2="' + (W - PR) + '" y2="' + gy.toFixed(1) + '" class="pf-curve-grid"/>' +
        '<text x="' + (PL - 6) + '" y="' + (gy + 3.5).toFixed(1) + '" text-anchor="end" class="pf-curve-ax">' +
          esc((gv > 0 ? "+" : gv < 0 ? "−" : "") + Math.abs(gv).toFixed(1) + "%") +
        "</text>";
    }
    if (yZero >= PT && yZero <= PT + plotH) {
      gridHtml += '<line x1="' + PL + '" y1="' + yZero.toFixed(1) + '" x2="' + (W - PR) + '" y2="' + yZero.toFixed(1) + '" class="pf-curve-zero"/>';
    }

    // X labels (start, mid if >= 3 and spatially distinct, end)
    var xLabels = '<text x="' + PL + '" y="' + (H - 6) + '" text-anchor="start" class="pf-curve-ax">' + esc(pts[0].date) + "</text>";
    if (pts.length >= 3) {
      var midX = PL + plotW / 2;
      var midIdx = 1, bestMid = Infinity;
      for (var mi = 1; mi < pts.length - 1; mi++) {
        var dm = Math.abs(coords[mi].x - midX);
        if (dm < bestMid) { bestMid = dm; midIdx = mi; }
      }
      if (coords[midIdx].x > PL + 75 && coords[midIdx].x < W - PR - 75) {
        xLabels += '<text x="' + coords[midIdx].x.toFixed(1) + '" y="' + (H - 6) + '" text-anchor="middle" class="pf-curve-ax">' + esc(pts[midIdx].date) + "</text>";
      }
    }
    xLabels += '<text x="' + (W - PR) + '" y="' + (H - 6) + '" text-anchor="end" class="pf-curve-ax">' + esc(pts[pts.length - 1].date) + "</text>";

    var dotsHtml = pts.length <= 24 ? coords.map(function (c) {
      return '<circle cx="' + c.x.toFixed(1) + '" cy="' + c.py.toFixed(1) + '" r="2.6" class="pf-curve-pt"/>';
    }).join("") : "";

    var benchKpiVal = "—";
    var benchKpiCls = "";
    if (benchId !== "NONE") {
      if (isNum(curve.benchReturn)) {
        benchKpiVal = fmtPct(curve.benchReturn);
        benchKpiCls = pctClass(curve.benchReturn);
      } else if (bState && bState.loading) {
        benchKpiVal = "加载中…";
      } else if (bState && bState.error) {
        benchKpiVal = "暂不可用";
      } else {
        benchKpiVal = "无对齐交易日";
      }
    }

    var kpisHtml = '<div class="pf-curve-kpis">' +
      '<div><span class="pf-mk">区间组合收益</span><b class="pf-mv ' + pctClass(curve.portReturn) + '">' + esc(fmtPct(curve.portReturn)) + "</b></div>" +
      (benchId !== "NONE"
        ? '<div><span class="pf-mk">' + esc(benchInfo.label) + '同期</span><b class="pf-mv ' + benchKpiCls + '">' + esc(benchKpiVal) + "</b></div>" +
          '<div><span class="pf-mk">超额 Alpha</span><b class="pf-mv ' + pctClass(curve.alpha) + '">' + (isNum(curve.alpha) ? esc(fmtPct(curve.alpha)) : "—") + "</b></div>"
        : "") +
      '<div><span class="pf-mk">区间最大回撤</span><b class="pf-mv ' + (isNum(curve.maxDrawdown) && curve.maxDrawdown < 0 ? "down" : "") + '">' + esc(fmtPct(curve.maxDrawdown)) + "</b></div>" +
      '<div><span class="pf-mk">统计区间</span><b class="pf-mv pf-curve-span">' + esc(curve.startDate) + " ~ " + esc(curve.endDate) + "</b></div>" +
    "</div>";

    var benchLabel = benchId !== "NONE" ? benchInfo.label : "";
    lastRenderedCurve = {
      curve: curve,
      coords: coords,
      W: W,
      PL: PL,
      PR: PR,
      PT: PT,
      PB: PB,
      H: H,
      benchLabel: benchLabel,
      baseCur: sum.baseCur,
      fx: sum.fx
    };

    var readoutHtml = '<div class="pf-curve-readout" id="pf-curve-readout">' +
      formatCurveReadout(pts[pts.length - 1], benchLabel, sum.baseCur, sum.fx) +
    "</div>";

    var svgHtml = '<div class="pf-curve-svg-wrap">' +
      '<svg class="pf-curve-svg" viewBox="0 0 ' + W + " " + H + '" preserveAspectRatio="xMidYMid meet" role="img" aria-label="个人组合净值曲线">' +
        '<defs><linearGradient id="pf-curve-grad" x1="0" y1="0" x2="0" y2="1">' +
          '<stop offset="0%" stop-color="var(--accent)" stop-opacity="0.22"/>' +
          '<stop offset="100%" stop-color="var(--accent)" stop-opacity="0.01"/>' +
        "</linearGradient></defs>" +
        gridHtml +
        '<path d="' + areaPath + '" fill="url(#pf-curve-grad)"/>' +
        (benchPath ? '<path d="' + benchPath + '" fill="none" class="pf-curve-bench-line"/>' : "") +
        '<path d="' + portPath + '" fill="none" class="pf-curve-port-line"/>' +
        dotsHtml +
        xLabels +
        '<line class="pf-curve-xhair" x1="0" y1="' + PT + '" x2="0" y2="' + (PT + plotH) + '" visibility="hidden"/>' +
        '<circle class="pf-curve-dot-p" cx="0" cy="0" r="4" visibility="hidden"/>' +
        '<circle class="pf-curve-dot-b" cx="0" cy="0" r="3.5" visibility="hidden"/>' +
      "</svg>" +
    "</div>";

    var benchAlignNote = (benchPath && curve.benchAlignedFrom && curve.benchAlignedFrom !== curve.startDate)
      ? ("自 " + esc(curve.benchAlignedFrom) + " 对齐")
      : "同起点归一化";
    var legendHtml = '<div class="pf-curve-foot muted small">' +
      '<span class="pf-curve-leg"><span><i class="pf-leg-port"></i>组合净值（' + (curve.useUsd ? "美元折算口径归一化" : "原币种口径归一化") + "）</span>" +
      (benchPath ? '<span><i class="pf-leg-bench"></i>' + esc(benchInfo.label) + "（" + benchAlignNote + "）</span>" : "") +
      "</span>" +
      "<span>每日行情就绪后自动记录当日资产，手动补录日期不会被覆盖。</span>" +
    "</div>";

    return '<div class="pf-curve-card" id="pf-curve-card">' +
      headHtml + kpisHtml + readoutHtml + svgHtml + legendHtml +
    "</div>";
  }

  function updateCurveHover(svgEl, clientX) {
    if (!svgEl || !lastRenderedCurve || !lastRenderedCurve.coords || !lastRenderedCurve.coords.length) return;
    var rect = svgEl.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    var relX = ((clientX - rect.left) / rect.width) * lastRenderedCurve.W;
    var coords = lastRenderedCurve.coords;
    var bestIdx = 0, bestDist = Infinity;
    for (var i = 0; i < coords.length; i++) {
      var d = Math.abs(coords[i].x - relX);
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    }
    var c = coords[bestIdx];
    var pt = lastRenderedCurve.curve.points[bestIdx];
    var xh = svgEl.querySelector(".pf-curve-xhair");
    var dp = svgEl.querySelector(".pf-curve-dot-p");
    var db = svgEl.querySelector(".pf-curve-dot-b");
    if (xh) { xh.setAttribute("x1", c.x.toFixed(1)); xh.setAttribute("x2", c.x.toFixed(1)); xh.setAttribute("visibility", "visible"); }
    if (dp) { dp.setAttribute("cx", c.x.toFixed(1)); dp.setAttribute("cy", c.py.toFixed(1)); dp.setAttribute("visibility", "visible"); }
    if (db) {
      if (isNum(c.by)) {
        db.setAttribute("cx", c.x.toFixed(1)); db.setAttribute("cy", c.by.toFixed(1)); db.setAttribute("visibility", "visible");
      } else {
        db.setAttribute("visibility", "hidden");
      }
    }
    var ro = document.getElementById("pf-curve-readout");
    if (ro) ro.innerHTML = formatCurveReadout(pt, lastRenderedCurve.benchLabel, lastRenderedCurve.baseCur, lastRenderedCurve.fx);
  }

  function resetCurveHover(svgEl) {
    if (!svgEl || !lastRenderedCurve || !lastRenderedCurve.curve.points.length) return;
    var xh = svgEl.querySelector(".pf-curve-xhair");
    var dp = svgEl.querySelector(".pf-curve-dot-p");
    var db = svgEl.querySelector(".pf-curve-dot-b");
    if (xh) xh.setAttribute("visibility", "hidden");
    if (dp) dp.setAttribute("visibility", "hidden");
    if (db) db.setAttribute("visibility", "hidden");
    var ro = document.getElementById("pf-curve-readout");
    var pts = lastRenderedCurve.curve.points;
    if (ro) ro.innerHTML = formatCurveReadout(pts[pts.length - 1], lastRenderedCurve.benchLabel, lastRenderedCurve.baseCur, lastRenderedCurve.fx);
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

  var EXP_COLORS = { USD: "var(--c1)", HKD: "var(--c2)", CNY: "var(--c4)", KRW: "var(--c5)" };

  function renderAggregateCard(sum) {
    if (!sum || (!sum.hasTotal && !sum.hasAnyRealized)) return "";
    var cur = sum.baseCur;
    var segHtml = '<div class="seg pf-base-seg" role="group" aria-label="汇总折算币种">' + BASE_CURS.map(function (c) {
      return '<button type="button" data-pf-base-cur="' + c + '" aria-pressed="' + (c === cur) + '">' + c + "</button>";
    }).join("") + "</div>";

    var eqPct = isNum(sum.equityRatio) ? sum.equityRatio : 0;
    var cashPct = isNum(sum.cashRatio) ? sum.cashRatio : 0;
    var levelBar = sum.hasTotal ? (
      '<div class="pf-alloc">' +
        '<div class="pf-alloc-head"><span>仓位水位</span><span>股票 <b>' + eqPct.toFixed(1) + '%</b> · 现金 <b>' + cashPct.toFixed(1) + '%</b></span></div>' +
        '<div class="pf-stack-bar" role="img" aria-label="股票占比 ' + eqPct.toFixed(1) + '%，现金占比 ' + cashPct.toFixed(1) + '%">' +
          '<i class="pf-seg-eq" style="width:' + Math.max(0, Math.min(100, eqPct)).toFixed(1) + '%"></i>' +
          '<i class="pf-seg-cash" style="width:' + Math.max(0, Math.min(100, cashPct)).toFixed(1) + '%"></i>' +
        "</div>" +
      "</div>"
    ) : "";

    var expBar = sum.exposures.length ? (
      '<div class="pf-alloc">' +
        '<div class="pf-alloc-head"><span>币种敞口（股票 + 现金）</span><span class="pf-exp-legend">' +
          sum.exposures.map(function (ex) {
            var col = EXP_COLORS[ex.currency] || "var(--accent)";
            return '<span><i style="background:' + col + '"></i>' + esc(CUR_SHORT[ex.currency] || ex.currency) + " <b>" + ex.ratio.toFixed(1) + "%</b></span>";
          }).join("") +
        "</span></div>" +
        '<div class="pf-stack-bar">' +
          sum.exposures.map(function (ex) {
            var col = EXP_COLORS[ex.currency] || "var(--accent)";
            return '<i style="width:' + Math.max(0, Math.min(100, ex.ratio)).toFixed(1) + "%;background:" + col + '"></i>';
          }).join("") +
        "</div>" +
      "</div>"
    ) : "";

    var fxNote = "";
    if (sum.fx) {
      var parts = [];
      if (isNum(sum.fx.USDHKD)) parts.push("1 USD = " + sum.fx.USDHKD.toFixed(4) + " HKD");
      if (isNum(sum.fx.USDCNY)) parts.push(sum.fx.USDCNY.toFixed(4) + " CNY");
      if (isNum(sum.fx.USDKRW)) parts.push(sum.fx.USDKRW.toFixed(2) + " KRW");
      fxNote = "参考汇率：" + parts.join(" / ") + (sum.fx.updatedAt ? "（" + String(sum.fx.updatedAt).slice(0, 10) + "）" : "");
    } else if (sum.missingFx.length) {
      fxNote = "暂缺汇率数据，未能折算：" + sum.missingFx.join("、");
    }
    if (sum.fx && sum.missingFx.length) fxNote += " · 缺少汇率未折算：" + sum.missingFx.join("、");

    return '<div class="pf-agg-card" id="pf-agg-card">' +
      '<div class="pf-agg-top">' +
        '<div>' +
          '<div class="pf-sum-k">组合总资产（折算 ' + esc(cur) + "）</div>" +
          '<div class="pf-agg-total">' + (isNum(sum.totalAssets) ? esc(fmtMoney(sum.totalAssets, cur)) : "—") + "</div>" +
        "</div>" +
        segHtml +
      "</div>" +
      '<div class="pf-agg-kpis">' +
        '<div><span class="pf-mk">股票总市值</span><b class="pf-mv">' + esc(fmtMoney(sum.totalEquity, cur)) + "</b></div>" +
        '<div><span class="pf-mk">现金余额 <button type="button" class="pf-inline-link" data-pf-cash="1">修改</button></span><b class="pf-mv">' + esc(fmtMoney(sum.totalCash, cur)) + "</b></div>" +
        '<div><span class="pf-mk">累计浮盈亏</span><b class="pf-mv ' + pctClass(sum.totalPnl) + '">' +
          (isNum(sum.totalPnl) ? esc(fmtSignedMoney(sum.totalPnl, cur)) + " (" + esc(fmtPct(sum.totalPnlPct)) + ")" : "—") +
        "</b></div>" +
        '<div><span class="pf-mk">当日盈亏</span><b class="pf-mv ' + pctClass(sum.totalDayPnl) + '">' +
          (isNum(sum.totalDayPnl) ? esc(fmtSignedMoney(sum.totalDayPnl, cur)) : "—") +
        "</b></div>" +
        (sum.hasAnyRealized ? '<div><span class="pf-mk">累计已实现盈亏</span><b class="pf-mv ' + pctClass(sum.totalRealized) + '">' + esc(fmtSignedMoney(sum.totalRealized, cur)) + "</b></div>" : "") +
        (sum.hasAnyDividend ? '<div><span class="pf-mk">累计现金分红</span><b class="pf-mv up">' + esc(fmtMoney(sum.totalDividend, cur)) + "</b></div>" : "") +
      "</div>" +
      '<div class="pf-alloc-grid">' + levelBar + expBar + "</div>" +
      (fxNote ? '<div class="pf-agg-foot muted small">' + esc(fxNote) + " · 仅用于总览估算，分币种账目仍按原币种精确统计。</div>" : "") +
    "</div>";
  }

  function sortThHtml(key, label) {
    var active = (meta.sortKey || "mktVal") === key;
    var dir = meta.sortDir === 1 ? 1 : -1;
    var arrow = active ? (dir === 1 ? " ▲" : " ▼") : "";
    var aria = active ? (dir === 1 ? "ascending" : "descending") : "none";
    return '<th class="pf-th-sort" aria-sort="' + aria + '"><button type="button" class="pf-sort-btn' + (active ? " is-active" : "") + '" data-pf-sort="' + esc(key) + '">' + esc(label) + arrow + "</button></th>";
  }

  function renderOverviewPanel() {
    var groups = computeGroups();
    var sum = computeSummary(groups);
    var count = Object.keys(holdings).length;
    var allTradesCount = getAllTrades().length;
    var hasCashOrRealized = sum.hasAnyCash || sum.hasAnyRealized || sum.hasAnyDividend || allTradesCount > 0;
    var h = '<section class="card pf-panel" id="pf-panel">' +
      '<div class="pf-head">' +
        '<div class="pf-title-wrap">' +
          '<h3 class="pf-title">我的持仓' + (count ? ' <span class="pf-count">' + count + ' 只</span>' : "") + "</h3>" +
          '<span class="muted small">仅保存在本地设备 · 支持多币种参考折算、净值曲线、结构诊断、分红与分批交易流水</span>' +
        "</div>" +
        '<div class="pf-actions">' +
          '<button type="button" class="btn btn-primary" data-pf-add="">+ 录入持仓</button>' +
          '<button type="button" class="btn" data-pf-trade="">记一笔交易</button>' +
          '<button type="button" class="btn" data-pf-ledger="1">交易流水' + (allTradesCount ? " (" + allTradesCount + ")" : "") + "</button>" +
          '<button type="button" class="btn" data-pf-cash="1">现金仓位</button>' +
          '<button type="button" class="btn" data-pf-sync="">导入 / 导出</button>' +
        "</div>" +
      "</div>";

    if (!count && !hasCashOrRealized && !snapshots.length) {
      h += '<div class="pf-empty">点击「+ 录入持仓」快捷填写持股与均价，或使用「记一笔交易」分批记账、「现金仓位」录入多币种现金，所有数据仅保存在本地设备。</div></section>';
      return h;
    }

    // 每日资产自动快照：仅在全部持仓均已获得有效行情（无加载中或缺失价格）且总资产 > 0 时写入，防止偏低落盘
    var quotesReady = groups.every(function (g) {
      return g.hasAllPrices && g.items.every(function (it) { return !it.loading; });
    });
    if (sum.hasTotal && quotesReady) recordAutoSnapshot(sum);
    if (!meta.curveCollapsed && snapshots.length >= 2 && meta.bench && meta.bench !== "NONE") {
      fetchBenchmarkBars(meta.bench);
    }
    if (!meta.diagCollapsed && count > 0) {
      ensureDiagRef(groups);
    }

    // 统一折算总览卡（总资产、股票/现金仓位水位、币种敞口、已实现盈亏、累计现金分红）
    h += renderAggregateCard(sum);
    // 组合净值曲线 & 基准对比卡
    h += renderEquityCurveCard(sum);
    // 组合结构诊断与股息卡（市场分布、行业分布、集中度预警、实收与预期股息）
    h += renderDiagnosticsCard(groups, sum);

    if (!count) {
      h += '<div class="pf-empty" style="margin-top:10px">当前仅录入了现金仓位/历史快照，尚未持有股票。点击「+ 录入持仓」或「记一笔交易」添加股票持仓。</div></section>';
      return h;
    }

    // Currency summary cards (原币种精确分账)
    h += '<div class="pf-sum-grid">';
    groups.forEach(function (g) {
      var cur = g.currency;
      h += '<div class="pf-sum-card" data-pf-cur="' + esc(cur) + '">' +
        '<div class="pf-sum-top"><span class="pf-cur-badge">' + esc(g.label) + '</span><span class="muted small">' + g.items.length + " 只持仓</span></div>" +
        '<div class="pf-sum-main">' +
          '<div class="pf-sum-k">股票市值</div>' +
          '<div class="pf-sum-v">' + (g.hasAnyPrice ? esc(fmtMoney(g.totalMkt, cur)) : "—") + "</div>" +
        "</div>" +
        '<div class="pf-sum-metrics">' +
          '<div><span class="pf-mk">投入成本</span><span class="pf-mv">' + esc(fmtMoney(g.totalCost, cur)) + "</span></div>" +
          (!g.hasAllPrices && g.hasAnyPrice ? '<div><span class="pf-mk">已获行情持仓成本</span><span class="pf-mv">' + esc(fmtMoney(g.pricedCost, cur)) + "</span></div>" : "") +
          (g.cash > 0 ? '<div><span class="pf-mk">现金余额</span><span class="pf-mv">' + esc(fmtMoney(g.cash, cur)) + "</span></div>" : "") +
          '<div><span class="pf-mk">累计浮盈亏</span><span class="pf-mv ' + pctClass(g.totalPnl) + '">' +
            (isNum(g.totalPnl) ? esc(fmtSignedMoney(g.totalPnl, cur)) + " (" + esc(fmtPct(g.totalPnlPct)) + ")" : "—") +
          "</span></div>" +
          '<div><span class="pf-mk">当日盈亏</span><span class="pf-mv ' + pctClass(g.hasDayPnl ? g.totalDayPnl : null) + '">' +
            (g.hasDayPnl ? esc(fmtSignedMoney(g.totalDayPnl, cur)) : "—") +
          "</span></div>" +
          (g.totalRealized !== 0 ? '<div><span class="pf-mk">已实现盈亏</span><span class="pf-mv ' + pctClass(g.totalRealized) + '">' + esc(fmtSignedMoney(g.totalRealized, cur)) + "</span></div>" : "") +
          (g.totalDividend > 0 ? '<div><span class="pf-mk">累计分红</span><span class="pf-mv up">' + esc(fmtMoney(g.totalDividend, cur)) + "</span></div>" : "") +
        "</div>" +
        (!g.hasAllPrices ? '<div class="pf-sum-note muted small">注：含 ' + g.unpricedCount + ' 只暂缺行情持仓，总市值与浮盈亏仅统计已获行情持仓' +
          (g.hasAnyPrice ? "（浮盈亏 = 已获行情持仓市值 − 已获行情持仓成本）" : "") + '；暂缺行情持仓的仓位占比显示 —。</div>' : "") +
      "</div>";
    });
    h += "</div>";
    h += pfQuoteSummary(groups);

    var useTotalW = sum.hasTotal && isNum(sum.totalAssets) && sum.totalAssets > 0 && (groups.length > 1 || sum.hasAnyCash);

    // Holdings per currency group (desktop table + mobile cards)
    groups.forEach(function (g) {
      var cur = g.currency;
      if (groups.length > 1) {
        h += '<div class="pf-group-label">' + esc(g.label) + " 明细</div>";
      }
      // Desktop table (sortable headers + dayPnl + dividend + totalReturn)
      h += '<div class="table-wrap pf-table-wrap"><table class="pf-table"><thead><tr>' +
        sortThHtml("name", "股票") +
        "<th>持股 / 成本</th>" +
        "<th>最新价</th>" +
        sortThHtml("mktVal", "持仓市值") +
        sortThHtml("dayPnl", "当日盈亏") +
        sortThHtml("pnl", "累计浮盈亏") +
        sortThHtml("totalReturn", "综合回报") +
        sortThHtml("weight", useTotalW ? "总资产占比" : "仓位占比") +
        "<th>操作</th>" +
        "</tr></thead><tbody>";
      g.items.forEach(function (it) {
        var dispW = useTotalW && isNum(it.totalWeight) ? it.totalWeight : it.weight;
        var wPct = isNum(dispW) ? dispW.toFixed(1) + "%" : "—";
        var wBar = isNum(dispW) ? Math.max(2, Math.min(100, dispW)).toFixed(1) : "0";
        var wTitle = useTotalW && isNum(it.weight) ? (' title="占本币股票 ' + it.weight.toFixed(1) + '%"') : "";
        var nameCell = (it.clickable
          ? '<button type="button" class="pf-link" data-pf-open="' + esc(it.ticker) + '">' + esc(it.name) + "</button>"
          : '<span>' + esc(it.name) + "</span>") +
          ' <span class="muted small">' + esc(it.ticker) + "</span>" +
          (it.tradeCount ? ' <span class="pf-tr-cnt" title="已记录 ' + it.tradeCount + ' 笔分批交易">' + it.tradeCount + "笔</span>" : "") +
          (it.note ? '<div class="muted small pf-note-line">' + esc(it.note) + "</div>" : "");
        var posCostCell = '<div>' + esc(fmtShares(it.shares)) + ' 股</div><div class="muted small">' + esc(fmtUnitPrice(it.avgCost, cur)) + "</div>";
        var dayCell = isNum(it.dayPnl)
          ? (esc(fmtSignedMoney(it.dayPnl, cur)) + (isNum(it.dayPct) ? '<div class="small">' + esc(fmtPct(it.dayPct)) + "</div>" : ""))
          : (isNum(it.dayPct) ? '<span class="small">' + esc(fmtPct(it.dayPct)) + "</span>" : "—");
        var pnlCell = isNum(it.pnl)
          ? (esc(fmtSignedMoney(it.pnl, cur)) + '<div class="small">' + esc(fmtPct(it.pnlPct)) + "</div>")
          : "—";
        var extraParts = [];
        if (it.realizedPnl !== 0) extraParts.push('已实现 <span class="' + pctClass(it.realizedPnl) + '">' + esc(fmtSignedMoney(it.realizedPnl, cur)) + "</span>");
        if (it.dividendTotal > 0) extraParts.push('分红 <span class="up">+' + esc(fmtMoney(it.dividendTotal, cur)) + "</span>");
        var totRetCell = isNum(it.totalReturn)
          ? ('<span class="' + pctClass(it.totalReturn) + '">' + esc(fmtSignedMoney(it.totalReturn, cur)) + '</span>' +
             (isNum(it.totalReturnPct) ? '<div class="small ' + pctClass(it.totalReturnPct) + '">' + esc(fmtPct(it.totalReturnPct)) + "</div>" : "") +
             (extraParts.length ? '<div class="pf-realized-sub muted small">' + extraParts.join(" · ") + "</div>" : ""))
          : "—";
        h += "<tr>" +
          "<td>" + nameCell + "</td>" +
          "<td>" + posCostCell + "</td>" +
          "<td>" + (it.loading && !isNum(it.price) ? '<span class="muted">加载中…</span>' : esc(fmtUnitPrice(it.price, cur))) + pfQuoteHtml(it.quote) + "</td>" +
          "<td>" + esc(fmtMoney(it.mktVal, cur)) + "</td>" +
          '<td class="' + pctClass(isNum(it.dayPnl) ? it.dayPnl : it.dayPct) + '">' + dayCell + "</td>" +
          '<td class="' + pctClass(it.pnl) + '">' + pnlCell + "</td>" +
          "<td>" + totRetCell + "</td>" +
          '<td><div class="pf-weight"' + wTitle + "><span>" + wPct + '</span><div class="pf-bar"><i style="width:' + wBar + '%"></i></div></div></td>' +
          '<td><div class="pf-ops">' +
            '<button type="button" class="btn pf-btn-sm" data-pf-trade="' + esc(it.ticker) + '">交易</button>' +
            '<button type="button" class="btn pf-btn-sm" data-pf-edit="' + esc(it.ticker) + '">编辑</button>' +
            '<button type="button" class="btn pf-btn-sm pf-btn-del" data-pf-del="' + esc(it.ticker) + '">清除</button>' +
          "</div></td></tr>";
      });
      h += "</tbody></table></div>";

      // Mobile cards
      h += '<div class="pf-cards">';
      g.items.forEach(function (it) {
        var dispW = useTotalW && isNum(it.totalWeight) ? it.totalWeight : it.weight;
        var wPct = isNum(dispW) ? dispW.toFixed(1) + "%" : "—";
        var wBar = isNum(dispW) ? Math.max(2, Math.min(100, dispW)).toFixed(1) : "0";
        var cardExtras = [];
        if (it.realizedPnl !== 0) cardExtras.push('已实现 <b class="' + pctClass(it.realizedPnl) + '">' + esc(fmtSignedMoney(it.realizedPnl, cur)) + "</b>");
        if (it.dividendTotal > 0) cardExtras.push('累计分红 <b class="up">+' + esc(fmtMoney(it.dividendTotal, cur)) + "</b>");
        if ((it.realizedPnl !== 0 || it.dividendTotal > 0) && isNum(it.totalReturn)) {
          cardExtras.push('综合回报 <b class="' + pctClass(it.totalReturn) + '">' + esc(fmtSignedMoney(it.totalReturn, cur)) + "</b>");
        }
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
            '<div><span>当日盈亏</span><b class="' + pctClass(isNum(it.dayPnl) ? it.dayPnl : it.dayPct) + '">' +
              (isNum(it.dayPnl) ? esc(fmtSignedMoney(it.dayPnl, cur)) + (isNum(it.dayPct) ? " (" + esc(fmtPct(it.dayPct)) + ")" : "") : (isNum(it.dayPct) ? esc(fmtPct(it.dayPct)) : "—")) +
            "</b></div>" +
            (it.dividendTotal > 0 ? '<div><span>累计分红</span><b class="up">+' + esc(fmtMoney(it.dividendTotal, cur)) + "</b></div>" : "") +
          "</div>" +
          (cardExtras.length ? '<div class="pf-realized-sub muted small">' + cardExtras.join(" · ") + "</div>" : "") +
          '<div class="pf-card-foot">' +
            '<div class="pf-weight"><span>' + (useTotalW ? "总占比 " : "占比 ") + wPct + '</span><div class="pf-bar"><i style="width:' + wBar + '%"></i></div></div>' +
            '<div class="pf-ops">' +
              '<button type="button" class="btn pf-btn-sm" data-pf-trade="' + esc(it.ticker) + '">交易</button>' +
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
        (pos.realizedPnl !== 0 ? '<span>已实现 <b class="' + pctClass(pos.realizedPnl) + '">' + esc(fmtSignedMoney(pos.realizedPnl, cur)) + "</b></span>" : "") +
        (pos.dividendTotal > 0 ? '<span>分红 <b class="up">' + esc(fmtMoney(pos.dividendTotal, cur)) + "</b></span>" : "") +
        (pos.note ? '<span class="muted small">备注：' + esc(pos.note) + "</span>" : "") +
      "</div>" +
      '<div class="pf-strip-acts">' +
        '<button type="button" class="btn pf-btn-sm pf-strip-edit" data-pf-trade="' + esc(tk) + '">记一笔</button>' +
        '<button type="button" class="btn pf-btn-sm pf-strip-edit" data-pf-edit="' + esc(tk) + '">编辑</button>' +
      "</div>" +
    "</div>";
  }

  // ------------------------------------------------------------ modals
  var modalEl = null;
  var modalMode = "edit"; // "edit" | "sync" | "cash" | "trade" | "snaps" | "ledger"
  var modalTicker = "";
  var modalTradeSide = "buy"; // "buy" | "sell" | "dividend"
  var modalLedgerSide = "all"; // "all" | "buy" | "sell" | "dividend"
  var modalLedgerTicker = "";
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

  function downloadCsvFile(csvText, filename) {
    try {
      if (typeof Blob === "undefined" || typeof URL === "undefined" || !URL.createObjectURL) return false;
      var blob = new Blob([csvText], { type: "text/csv;charset=utf-8;" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { try { URL.revokeObjectURL(url); } catch (e) {} }, 1000);
      return true;
    } catch (e) { return false; }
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
      var sideBtn = e.target.closest("[data-pf-trade-side]");
      if (sideBtn) {
        var nextSide = sideBtn.getAttribute("data-pf-trade-side");
        if (nextSide === "buy" || nextSide === "sell" || nextSide === "dividend") {
          modalTradeSide = nextSide;
          modalMsg = { text: "", kind: "" };
          renderModal();
        }
        return;
      }
      var ledgerSideBtn = e.target.closest("[data-pf-ledger-side]");
      if (ledgerSideBtn) {
        var ls = ledgerSideBtn.getAttribute("data-pf-ledger-side");
        if (ls === "all" || ls === "buy" || ls === "sell" || ls === "dividend") {
          modalLedgerSide = ls;
          renderModal();
        }
        return;
      }
      if (e.target.closest("[data-pf-open-ledger]")) {
        modalMode = "ledger";
        modalLedgerTicker = modalTicker || "";
        modalLedgerSide = "all";
        modalMsg = { text: "", kind: "" };
        renderModal();
        return;
      }
      if (e.target.closest("[data-pf-export-csv]")) {
        var csv = exportTradesCsv({ ticker: modalLedgerTicker, side: modalLedgerSide });
        var fname = "portfolio-trades-" + todayYmd() + ".csv";
        if (downloadCsvFile(csv, fname)) {
          setModalMsg("已导出流水 CSV（" + fname + "）。", "ok");
        } else {
          setModalMsg("当前环境不支持文件下载。", "err");
        }
        return;
      }
      var delTrBtn = e.target.closest("[data-pf-del-trade]");
      if (delTrBtn) {
        var dTk = delTrBtn.getAttribute("data-pf-del-tk") || modalTicker;
        var dId = delTrBtn.getAttribute("data-pf-del-trade");
        var dSrc = delTrBtn.getAttribute("data-pf-del-src") || "active";
        if (!window.confirm("确定撤回/删除这笔流水记录吗？持仓均价与累计盈亏将按剩余流水自动回冲。")) return;
        var dRes = deleteTrade(dTk, dId, dSrc);
        if (dRes.ok) {
          modalMsg = { text: "已撤回该笔流水并同步更新持仓统计。", kind: "ok" };
          if (window.StockDash && window.StockDash.render) window.StockDash.render();
          renderModal();
        } else {
          setModalMsg(dRes.error || "撤回流水失败。", "err");
        }
        return;
      }
      if (e.target.closest("[data-pf-use-custom]")) {
        var cInp = modalEl.querySelector("#pf-custom-ticker");
        var cTk = normInputTicker(cInp ? cInp.value : "");
        if (!cTk) {
          setModalMsg("请输入有效的股票代码（如 AAPL、0700.HK、600519）。", "err");
          return;
        }
        modalTicker = cTk;
        if (modalMode === "trade" && modalTradeSide === "sell" && !holdings[modalTicker]) {
          modalTradeSide = "buy";
        }
        modalMsg = { text: "已切换到代码 " + cTk + "。", kind: "ok" };
        renderModal();
        return;
      }
      var snapDelBtn = e.target.closest("[data-pf-snap-del]");
      if (snapDelBtn) {
        var delDate = snapDelBtn.getAttribute("data-pf-snap-del");
        if (delDate && removeSnapshot(delDate)) {
          modalMsg = { text: "已删除 " + delDate + " 的净值快照。", kind: "ok" };
          if (window.StockDash && window.StockDash.render) window.StockDash.render();
          renderModal();
        }
        return;
      }
      if (e.target.closest("[data-pf-snap-now]")) {
        var groupsNow = computeGroups();
        var sumNow = computeSummary(groupsNow);
        if (!sumNow.hasTotal || !isNum(sumNow.totalAssets) || sumNow.totalAssets <= 0) {
          modalMsg = { text: "当前尚无有效组合总资产，请先录入持仓或现金。", kind: "err" };
          renderModal();
          return;
        }
        var usdNow = convertAmount(sumNow.totalAssets, sumNow.baseCur, "USD", sumNow.fx);
        var okNow = upsertSnapshot({
          date: todayYmd(),
          baseCur: sumNow.baseCur,
          totalAssets: Math.round(sumNow.totalAssets * 100) / 100,
          usdAssets: isNum(usdNow) && usdNow > 0 ? Math.round(usdNow * 100) / 100 : undefined,
          totalEquity: isNum(sumNow.totalEquity) ? Math.round(sumNow.totalEquity * 100) / 100 : undefined,
          totalCash: isNum(sumNow.totalCash) ? Math.round(sumNow.totalCash * 100) / 100 : undefined,
          totalPnl: isNum(sumNow.totalPnl) ? Math.round(sumNow.totalPnl * 100) / 100 : undefined,
          manual: false
        });
        modalMsg = okNow
          ? { text: "已更新今日快照（" + todayYmd() + " · " + fmtMoney(sumNow.totalAssets, sumNow.baseCur) + "）。", kind: "ok" }
          : { text: "保存失败：浏览器本地存储不可用或空间已满。", kind: "err" };
        if (okNow && window.StockDash && window.StockDash.render) window.StockDash.render();
        renderModal();
        return;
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
        var pack = { v: 2, p: exportData() };
        var em = exportMeta();
        if (em) pack.m = em;
        var code = b64Encode(pack);
        var out = modalEl.querySelector("#pf-export-out");
        if (out) { out.value = code; out.hidden = false; }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(code).then(function () {
            modalMsg = { text: "已复制持仓配置码（" + Object.keys(holdings).length + " 只持仓，含现金、交易记录与净值快照）。", kind: "ok" };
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
      var impReplace = e.target.closest("[data-pf-import-apply]");
      var impMerge = e.target.closest("[data-pf-import-merge]");
      if (impReplace || impMerge) {
        var inp = modalEl.querySelector("#pf-import-in");
        if (!inp || !String(inp.value || "").trim()) {
          modalMsg = { text: "请先粘贴持仓配置码。", kind: "err" };
          renderModal();
          return;
        }
        var impMode = impMerge ? "merge" : "replace";
        var promptTxt = impMerge
          ? "确定合并导入配置码吗？现有持仓将被保留，同代码条目按导入内容更新，快照与归档流水自动去重合并。"
          : "确定导入配置码并覆盖当前全部持仓吗？";
        if (!window.confirm(promptTxt)) return;
        var res = importData(inp ? inp.value : "", impMode);
        if (res.ok) {
          modalMsg = { text: (impMerge ? "合并导入成功" : "覆盖导入成功") + "，当前共 " + res.count + " 只持仓。", kind: "ok" };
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
        if (modalMode === "trade" && modalTradeSide === "sell" && !holdings[modalTicker]) {
          modalTradeSide = "buy";
        }
        renderModal();
      } else if (e.target && e.target.id === "pf-ledger-ticker") {
        modalLedgerTicker = normTicker(e.target.value);
        renderModal();
      } else if (e.target && e.target.id === "pf-tr-link-cash") {
        updateTradePreview();
      }
    });

    modalEl.addEventListener("input", function (e) {
      if (e.target && (e.target.id === "pf-in-shares" || e.target.id === "pf-in-cost")) {
        updateModalPreview();
      } else if (e.target && (e.target.id === "pf-tr-shares" || e.target.id === "pf-tr-price" || e.target.id === "pf-tr-fee" || e.target.id === "pf-tr-div-amount")) {
        updateTradePreview();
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
      } else if (e.target && e.target.id === "pf-cash-form") {
        e.preventDefault();
        var nextCash = {};
        var bad = "";
        CUR_LIST.forEach(function (c) {
          var el = modalEl.querySelector("#pf-cash-" + c);
          var raw = el ? String(el.value || "").trim() : "";
          if (!raw) { nextCash[c] = 0; return; }
          var v = Number(raw);
          if (!isNum(v) || v < 0 || v >= 1e15) { bad = c; return; }
          nextCash[c] = v;
        });
        if (bad) { setModalMsg(bad + " 现金金额无效，请输入大于等于 0 的数字。", "err"); return; }
        if (!setCashMap(nextCash)) {
          setModalMsg("保存失败：浏览器本地存储不可用或空间已满。", "err");
          return;
        }
        closeModal();
        if (window.StockDash && window.StockDash.render) window.StockDash.render();
      } else if (e.target && e.target.id === "pf-snap-form") {
        e.preventDefault();
        var sDate = String((modalEl.querySelector("#pf-snap-date") || {}).value || "").trim();
        var sCur = String((modalEl.querySelector("#pf-snap-cur") || {}).value || meta.baseCur).toUpperCase();
        var sTotal = Number((modalEl.querySelector("#pf-snap-total") || {}).value);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(sDate)) { setModalMsg("请选择有效日期（YYYY-MM-DD）。", "err"); return; }
        if (!isNum(sTotal) || sTotal <= 0 || sTotal >= 1e15) { setModalMsg("总资产必须大于 0。", "err"); return; }
        if (BASE_CURS.indexOf(sCur) < 0) sCur = "USD";
        var sUsd = convertAmount(sTotal, sCur, "USD");
        if (!upsertSnapshot({
          date: sDate,
          baseCur: sCur,
          totalAssets: Math.round(sTotal * 100) / 100,
          usdAssets: isNum(sUsd) && sUsd > 0 ? Math.round(sUsd * 100) / 100 : undefined,
          manual: true
        })) {
          setModalMsg("保存失败：浏览器本地存储不可用或空间已满。", "err");
          return;
        }
        modalMsg = { text: "已保存快照：" + sDate + " · " + fmtMoney(sTotal, sCur) + "（手动记录）。", kind: "ok" };
        if (window.StockDash && window.StockDash.render) window.StockDash.render();
        renderModal();
      } else if (e.target && e.target.id === "pf-trade-form") {
        e.preventDefault();
        var ttk = normTicker((modalEl.querySelector("#pf-sel-ticker") || {}).value || modalTicker);
        var tDate = String((modalEl.querySelector("#pf-tr-date") || {}).value || "").trim();
        var tNote = String((modalEl.querySelector("#pf-tr-note") || {}).value || "").trim();
        var linkCashEl = modalEl.querySelector("#pf-tr-link-cash");
        var linkCash = !!(linkCashEl && linkCashEl.checked);
        var trPayload;
        if (modalTradeSide === "dividend") {
          var tDivAmt = Number((modalEl.querySelector("#pf-tr-div-amount") || {}).value);
          trPayload = { side: "dividend", amount: tDivAmt, date: tDate, note: tNote, linkCash: linkCash };
        } else {
          var tShares = Number((modalEl.querySelector("#pf-tr-shares") || {}).value);
          var tPrice = Number((modalEl.querySelector("#pf-tr-price") || {}).value);
          var tFee = Number((modalEl.querySelector("#pf-tr-fee") || {}).value || 0);
          trPayload = {
            side: modalTradeSide,
            shares: tShares,
            price: tPrice,
            fee: isNum(tFee) && tFee >= 0 ? tFee : 0,
            date: tDate,
            note: tNote,
            linkCash: linkCash
          };
        }
        var trRes = recordTrade(ttk, trPayload);
        if (!trRes.ok) {
          setModalMsg(trRes.error || "交易录入失败。", "err");
          return;
        }
        var cur = resolveStockInfo(ttk).currency;
        var cashTail = linkCash && isNum(trRes.cashBalance) ? ("；" + cur + " 现金余额更新为 " + fmtMoney(trRes.cashBalance, cur)) : "";
        var okText = (modalTradeSide === "dividend"
          ? ("已记入现金分红 " + fmtMoney(trRes.trade.amount, cur) + "，累计实收分红 " + fmtMoney(trRes.dividendTotal, cur))
          : modalTradeSide === "buy"
          ? ("已记入买入：当前持股 " + fmtShares(trRes.shares) + " 股，新均价 " + fmtUnitPrice(trRes.avgCost, cur))
          : (trRes.closed
              ? ("已全部清仓 " + ttk + "，本次已实现盈亏 " + fmtSignedMoney(trRes.realized, cur) + "（流水已归档）")
              : ("已记入卖出：剩余 " + fmtShares(trRes.shares) + " 股，本次已实现盈亏 " + fmtSignedMoney(trRes.realized, cur)))) + cashTail;
        if (window.StockDash && window.StockDash.render) window.StockDash.render();
        if (trRes.closed) {
          closeModal();
        } else {
          modalMsg = { text: okText, kind: "ok" };
          renderModal();
        }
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

  function updateTradePreview() {
    if (!modalEl || modalMode !== "trade") return;
    var pv = modalEl.querySelector("#pf-tr-preview");
    if (!pv) return;
    var tk = normTicker((modalEl.querySelector("#pf-sel-ticker") || {}).value || modalTicker);
    var existing = holdings[tk] || null;
    var info = resolveStockInfo(tk);
    var cur = (existing && existing.currency) || info.currency;
    var linkCashEl = modalEl.querySelector("#pf-tr-link-cash");
    var linkCash = !!(linkCashEl && linkCashEl.checked);
    var curCash = isNum(meta.cash[cur]) ? meta.cash[cur] : 0;

    if (modalTradeSide === "dividend") {
      var divAmt = Number((modalEl.querySelector("#pf-tr-div-amount") || {}).value);
      if (!isNum(divAmt) || divAmt <= 0) {
        pv.innerHTML = '<span class="muted small">填写税后到账现金分红金额，不改变持股数与成本均价。</span>';
        return;
      }
      var curDiv = existing && isNum(existing.dividendTotal) ? existing.dividendTotal : 0;
      pv.innerHTML = '<span>本次实收分红 <b class="up">' + esc(fmtMoney(divAmt, cur)) + "</b></span>" +
        (existing ? (' · <span>记入后该股累计分红 <b>' + esc(fmtMoney(curDiv + divAmt, cur)) + "</b></span>") : ' · <span class="muted">将计入组合累计现金分红并归档流水</span>') +
        (linkCash ? (' · <span>' + esc(cur) + ' 现金 → <b>' + esc(fmtMoney(curCash + divAmt, cur)) + "</b></span>") : "");
      return;
    }

    var shares = Number((modalEl.querySelector("#pf-tr-shares") || {}).value);
    var price = Number((modalEl.querySelector("#pf-tr-price") || {}).value);
    var fee = Number((modalEl.querySelector("#pf-tr-fee") || {}).value || 0);
    if (!isNum(fee) || fee < 0) fee = 0;

    if (!isNum(shares) || shares <= 0 || !isNum(price) || price <= 0) {
      pv.innerHTML = '<span class="muted small">' +
        (modalTradeSide === "buy" ? "填写买入股数与成交价后，自动预览新持股数与加权成本均价。" : "填写卖出股数与成交价后，自动预览本次已实现盈亏与剩余持股。") +
      "</span>";
      return;
    }

    if (modalTradeSide === "buy") {
      var oldSh = existing ? existing.shares : 0;
      var oldCost = existing ? existing.shares * existing.avgCost : 0;
      var newSh = oldSh + shares;
      var buySpend = shares * price + fee;
      var newAvg = (oldCost + buySpend) / newSh;
      pv.innerHTML = '<span>成交额 <b>' + esc(fmtMoney(buySpend, cur)) + "</b></span>" +
        ' · <span>交易后持股 <b>' + esc(fmtShares(newSh)) + " 股</b></span>" +
        ' · <span>新均价 <b>' + esc(fmtUnitPrice(newAvg, cur)) + "</b></span>" +
        (linkCash ? (' · <span>' + esc(cur) + ' 现金 → <b>' + esc(fmtMoney(Math.max(0, curCash - buySpend), cur)) + "</b></span>") : "");
      return;
    }

    if (!existing) {
      pv.innerHTML = '<span class="down">当前无该股持仓，无法卖出。</span>';
      return;
    }
    if (shares > existing.shares + 1e-9) {
      pv.innerHTML = '<span class="down">卖出股数超出当前持股数（最多 ' + esc(fmtShares(existing.shares)) + " 股）。</span>";
      return;
    }
    var realized = (price - existing.avgCost) * shares - fee;
    var costPart = existing.avgCost * shares;
    var rPct = costPart > 0 ? (realized / costPart) * 100 : null;
    var rem = Math.max(0, existing.shares - shares);
    var sellGet = Math.max(0, shares * price - fee);
    pv.innerHTML = '<span>本次已实现盈亏 <b class="' + pctClass(realized) + '">' + esc(fmtSignedMoney(realized, cur)) +
      (isNum(rPct) ? " (" + esc(fmtPct(rPct)) + ")" : "") + "</b></span>" +
      ' · <span>' + (rem <= 1e-9 ? "<b>将全部清仓</b>（已实现盈亏与流水自动归档）" : ("剩余持股 <b>" + esc(fmtShares(rem)) + " 股</b>")) + "</span>" +
      (linkCash ? (' · <span>' + esc(cur) + ' 现金 → <b>' + esc(fmtMoney(curCash + sellGet, cur)) + "</b></span>") : "");
  }

  function renderCustomTickerBar() {
    return '<div class="pf-custom-tk">' +
      '<input id="pf-custom-ticker" class="pf-input" type="text" placeholder="或直接输入任意代码（如 AAPL / 0700.HK / 600519）">' +
      '<button type="button" class="btn pf-btn-sm" data-pf-use-custom="1">切换代码</button>' +
    "</div>";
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
            '<div><h3>持仓导入 / 导出</h3><div class="muted small">跨设备同步或本地备份（共 ' + count + " 只持仓、" + snapshots.length + " 天净值快照，同步现金仓位、交易流水与归档）</div></div>" +
            '<button type="button" class="em-close" data-pf-close="1" aria-label="关闭">✕</button>' +
          "</div>" +
          '<div class="em-body wl-body">' +
            msgHtml +
            '<div class="wl-sync">' +
              '<div class="wl-sync-row"><button type="button" class="btn" data-pf-copy-code="1">导出并复制持仓码</button></div>' +
              '<textarea id="pf-export-out" class="wl-code-out" rows="3" readonly' + (exportedCode ? "" : " hidden") + ">" + esc(exportedCode || "") + "</textarea>" +
              '<div class="wl-sync-row pf-sync-imp-row" style="margin-top:10px">' +
                '<textarea id="pf-import-in" class="wl-import-ta" rows="3" placeholder="在此粘贴持仓配置码（或自选+持仓配置码）…"></textarea>' +
                '<div class="pf-sync-imp-btns">' +
                  '<button type="button" class="btn btn-primary" data-pf-import-apply="1">覆盖导入</button>' +
                  '<button type="button" class="btn" data-pf-import-merge="1">合并导入</button>' +
                "</div>" +
              "</div>" +
            "</div>" +
          "</div>" +
        "</div>";
      return;
    }

    if (modalMode === "ledger") {
      var allRows = getAllTrades();
      var tickerOptsMap = {};
      allRows.forEach(function (r) {
        if (!tickerOptsMap[r.ticker]) tickerOptsMap[r.ticker] = r.name || r.ticker;
      });
      var filtered = getAllTrades({ ticker: modalLedgerTicker, side: modalLedgerSide });
      var tickerOpts = '<option value="">全部标的（' + Object.keys(tickerOptsMap).length + ' 只）</option>' +
        Object.keys(tickerOptsMap).sort().map(function (tk) {
          return '<option value="' + esc(tk) + '"' + (tk === modalLedgerTicker ? " selected" : "") + ">" + esc(tickerOptsMap[tk]) + " · " + esc(tk) + "</option>";
        }).join("");
      var sideSeg = '<div class="seg pf-bench-seg" role="group" aria-label="按类型筛选">' +
        [["all", "全部"], ["buy", "买入"], ["sell", "卖出"], ["dividend", "分红"]].map(function (o) {
          return '<button type="button" data-pf-ledger-side="' + o[0] + '" aria-pressed="' + (modalLedgerSide === o[0]) + '">' + o[1] + "</button>";
        }).join("") + "</div>";
      var rowsHtml = filtered.length ? filtered.map(function (tr) {
        var cur = tr.currency || "USD";
        var srcBadge = tr.source === "closed" ? '<span class="pf-snap-badge is-auto">已归档</span>' : "";
        var delBtn = '<button type="button" class="btn pf-btn-sm pf-btn-del" data-pf-del-trade="' + esc(tr.id) + '" data-pf-del-tk="' + esc(tr.ticker) + '" data-pf-del-src="' + esc(tr.source) + '">撤回</button>';
        if (tr.side === "dividend") {
          return '<div class="pf-ledger-row pf-ledger-full-row">' +
            '<span class="pf-tr-side is-div">息</span>' +
            '<span class="muted">' + esc(tr.date) + "</span>" +
            '<b>' + esc(tr.ticker) + "</b>" +
            srcBadge +
            '<span class="pf-ledger-desc">现金分红' + (tr.note ? " · " + esc(tr.note) : "") + "</span>" +
            '<span class="pf-tr-real up">+' + esc(fmtMoney(tr.amount, cur)) + "</span>" +
            delBtn +
          "</div>";
        }
        return '<div class="pf-ledger-row pf-ledger-full-row">' +
          '<span class="pf-tr-side ' + (tr.side === "buy" ? "is-buy" : "is-sell") + '">' + (tr.side === "buy" ? "买" : "卖") + "</span>" +
          '<span class="muted">' + esc(tr.date) + "</span>" +
          '<b>' + esc(tr.ticker) + "</b>" +
          srcBadge +
          '<span class="pf-ledger-desc">' + esc(fmtShares(tr.shares)) + " 股 × " + esc(fmtUnitPrice(tr.price, cur)) + (tr.fee > 0 ? " (费 " + esc(fmtMoney(tr.fee, cur)) + ")" : "") + (tr.note ? " · " + esc(tr.note) : "") + "</span>" +
          (isNum(tr.realized) ? '<span class="pf-tr-real ' + pctClass(tr.realized) + '">' + esc(fmtSignedMoney(tr.realized, cur)) + "</span>" : '<span class="pf-tr-real muted">' + esc(fmtMoney(tr.shares * tr.price, cur)) + "</span>") +
          delBtn +
        "</div>";
      }).join("") : '<div class="muted small" style="padding:12px 0">当前筛选条件下暂无交易或分红流水。</div>';

      m.innerHTML = '<div class="em-backdrop" data-pf-close="1"></div>' +
        '<div class="em-dialog wl-dialog pf-dialog pf-ledger-dialog" role="dialog" aria-modal="true" aria-label="全部交易与分红流水">' +
          '<div class="em-head">' +
            '<div><h3>全部交易与分红流水</h3><div class="muted small">共 ' + allRows.length + " 笔（含已清仓归档流水） · 支持按标的/类型筛选、撤回回冲与 CSV 导出</div></div>" +
            '<button type="button" class="em-close" data-pf-close="1" aria-label="关闭">✕</button>' +
          "</div>" +
          '<div class="em-body pf-form">' +
            msgHtml +
            '<div class="pf-ledger-bar">' +
              '<select id="pf-ledger-ticker" class="pf-input pf-ledger-sel">' + tickerOpts + "</select>" +
              sideSeg +
              '<button type="button" class="btn pf-btn-sm" data-pf-export-csv="1"' + (filtered.length ? "" : " disabled") + ">导出 CSV</button>" +
            "</div>" +
            '<div class="pf-ledger-list pf-ledger-full-list">' + rowsHtml + "</div>" +
          "</div>" +
        "</div>";
      return;
    }

    if (modalMode === "cash") {
      var cashInputs = CUR_LIST.map(function (c) {
        var val = isNum(meta.cash[c]) && meta.cash[c] > 0 ? meta.cash[c] : "";
        return '<label class="pf-field"><span>' + esc(CUR_LABEL[c]) + ' 现金（' + esc(curPrefix(c)) + '）</span>' +
          '<input id="pf-cash-' + c + '" class="pf-input" type="number" step="any" min="0" placeholder="0" value="' + esc(val) + '"></label>';
      }).join("");
      m.innerHTML = '<div class="em-backdrop" data-pf-close="1"></div>' +
        '<div class="em-dialog wl-dialog pf-dialog" role="dialog" aria-modal="true" aria-label="多币种现金仓位">' +
          '<div class="em-head">' +
            '<div><h3>现金仓位管理</h3><div class="muted small">按币种录入可用现金，自动计算总资产、股票/现金水位与币种敞口</div></div>' +
            '<button type="button" class="em-close" data-pf-close="1" aria-label="关闭">✕</button>' +
          "</div>" +
          '<form id="pf-cash-form" class="em-body pf-form">' +
            msgHtml +
            '<div class="pf-field-row">' + cashInputs + "</div>" +
            '<div class="pf-form-foot">' +
              '<span class="muted small">留空或填 0 表示该币种无现金</span>' +
              '<div class="pf-form-right">' +
                '<button type="button" class="btn" data-pf-close="1">取消</button>' +
                '<button type="submit" class="btn btn-primary">保存现金</button>' +
              "</div>" +
            "</div>" +
          "</form>" +
        "</div>";
      return;
    }

    if (modalMode === "snaps") {
      var curOpts = BASE_CURS.map(function (c) {
        return '<option value="' + c + '"' + (c === meta.baseCur ? " selected" : "") + ">" + c + "</option>";
      }).join("");
      var listRev = snapshots.slice().reverse();
      var snapRows = listRev.length ? listRev.map(function (s) {
        var usdNote = (s.baseCur !== "USD" && isNum(s.usdAssets)) ? (' <span class="muted small">(≈ ' + esc(fmtMoney(s.usdAssets, "USD")) + ")</span>") : "";
        var splitNote = (isNum(s.totalEquity) && isNum(s.totalCash))
          ? ('<div class="muted small">股票 ' + esc(fmtMoney(s.totalEquity, s.baseCur)) + " · 现金 " + esc(fmtMoney(s.totalCash, s.baseCur)) + (isNum(s.totalPnl) ? (" · 浮盈 " + esc(fmtSignedMoney(s.totalPnl, s.baseCur))) : "") + "</div>")
          : "";
        return '<div class="pf-ledger-row pf-snap-row">' +
          '<span class="pf-snap-date">' + esc(s.date) + "</span>" +
          '<span class="pf-snap-val"><b>' + esc(fmtMoney(s.totalAssets, s.baseCur)) + "</b>" + usdNote + splitNote + "</span>" +
          '<span class="pf-snap-badge ' + (s.manual ? "is-manual" : "is-auto") + '">' + (s.manual ? "手动" : "自动") + "</span>" +
          '<button type="button" class="btn pf-btn-sm pf-btn-del pf-snap-del" data-pf-snap-del="' + esc(s.date) + '">删除</button>' +
        "</div>";
      }).join("") : '<div class="muted small" style="padding:8px 0">暂无快照记录，可在上方手动补录历史日期的总资产。</div>';

      m.innerHTML = '<div class="em-backdrop" data-pf-close="1"></div>' +
        '<div class="em-dialog wl-dialog pf-dialog" role="dialog" aria-modal="true" aria-label="净值快照管理">' +
          '<div class="em-head">' +
            '<div><h3>净值快照管理</h3><div class="muted small">已保存 ' + snapshots.length + " / " + MAX_SNAPS + " 天 · 可补录历史日期总资产或修正某日数据</div></div>" +
            '<button type="button" class="em-close" data-pf-close="1" aria-label="关闭">✕</button>' +
          "</div>" +
          '<form id="pf-snap-form" class="em-body pf-form">' +
            msgHtml +
            '<div class="pf-field-row pf-snap-form-row">' +
              '<label class="pf-field"><span>日期</span><input id="pf-snap-date" class="pf-input" type="date" max="' + esc(todayYmd()) + '" value="' + esc(todayYmd()) + '" required></label>' +
              '<label class="pf-field"><span>币种</span><select id="pf-snap-cur" class="pf-input">' + curOpts + "</select></label>" +
              '<label class="pf-field"><span>当日总资产（股票 + 现金）</span><input id="pf-snap-total" class="pf-input" type="number" step="any" min="0" required placeholder="例如 100000"></label>' +
            "</div>" +
            '<div class="pf-form-foot">' +
              '<button type="button" class="btn" data-pf-snap-now="1">立即更新今日快照</button>' +
              '<div class="pf-form-right">' +
                '<button type="button" class="btn" data-pf-close="1">关闭</button>' +
                '<button type="submit" class="btn btn-primary">保存 / 补录</button>' +
              "</div>" +
            "</div>" +
            '<div class="pf-ledger">' +
              '<div class="pf-ledger-head"><span>历史快照列表（按日期倒序）</span><span class="muted small">手动快照不会被自动覆盖</span></div>' +
              '<div class="pf-ledger-list pf-snap-list">' + snapRows + "</div>" +
            "</div>" +
          "</form>" +
        "</div>";
      return;
    }

    var cands = candidateStocks(modalTicker);
    if (!modalTicker && cands.length) modalTicker = cands[0].ticker;
    var existing = holdings[modalTicker] || null;
    var info = resolveStockInfo(modalTicker);
    var cur = (existing && existing.currency) || info.currency;
    var optsHtml = cands.map(function (c) {
      var heldMark = holdings[c.ticker] ? "（已持仓）" : "";
      return '<option value="' + esc(c.ticker) + '"' + (c.ticker === modalTicker ? " selected" : "") + ">" +
        esc(c.name) + " · " + esc(c.ticker) + " [" + esc(c.currency) + "]" + heldMark + "</option>";
    }).join("");

    if (modalMode === "trade") {
      var canSell = !!(existing && existing.shares > 0);
      if (modalTradeSide === "sell" && !canSell) modalTradeSide = "buy";
      var isDivMode = modalTradeSide === "dividend";
      var curPosLine = existing
        ? ("当前持股 " + fmtShares(existing.shares) + " 股 · 均价 " + fmtUnitPrice(existing.avgCost, cur) + (isNum(info.price) ? " · 最新 " + fmtUnitPrice(info.price, cur) : ""))
        : ("当前尚未持仓" + (isNum(info.price) ? " · 最新 " + fmtUnitPrice(info.price, cur) : ""));
      var trades = (existing && Array.isArray(existing.trades) ? existing.trades.slice().reverse() : []);
      var ledgerSummary = [];
      if (existing && existing.realizedPnl) {
        ledgerSummary.push('<span class="' + pctClass(existing.realizedPnl) + '">累计已实现 ' + esc(fmtSignedMoney(existing.realizedPnl, cur)) + "</span>");
      }
      if (existing && existing.dividendTotal > 0) {
        ledgerSummary.push('<span class="up">累计分红 ' + esc(fmtMoney(existing.dividendTotal, cur)) + "</span>");
      }
      var ledgerHtml = trades.length ? (
        '<div class="pf-ledger">' +
          '<div class="pf-ledger-head"><span>近期交易/分红流水（共 ' + trades.length + ' 笔） <button type="button" class="pf-inline-link" data-pf-open-ledger="1">查看全部流水 →</button></span>' +
            (ledgerSummary.length ? ('<span class="pf-ledger-sums">' + ledgerSummary.join(" · ") + "</span>") : "") +
          "</div>" +
          '<div class="pf-ledger-list">' + trades.slice(0, 10).map(function (tr) {
            var undoBtn = '<button type="button" class="btn pf-btn-sm pf-btn-del" data-pf-del-trade="' + esc(tr.id) + '" data-pf-del-tk="' + esc(modalTicker) + '" data-pf-del-src="active">撤回</button>';
            if (tr.side === "dividend") {
              return '<div class="pf-ledger-row">' +
                '<span class="pf-tr-side is-div">息</span>' +
                '<span class="muted">' + esc(tr.date) + "</span>" +
                '<span>现金分红' + (tr.note ? " · " + esc(tr.note) : "") + "</span>" +
                '<span class="pf-tr-real up">+' + esc(fmtMoney(tr.amount, cur)) + "</span>" +
                undoBtn +
              "</div>";
            }
            return '<div class="pf-ledger-row">' +
              '<span class="pf-tr-side ' + (tr.side === "buy" ? "is-buy" : "is-sell") + '">' + (tr.side === "buy" ? "买" : "卖") + "</span>" +
              '<span class="muted">' + esc(tr.date) + "</span>" +
              "<span>" + esc(fmtShares(tr.shares)) + " 股 × " + esc(fmtUnitPrice(tr.price, cur)) + (tr.fee > 0 ? " (费 " + esc(fmtMoney(tr.fee, cur)) + ")" : "") + "</span>" +
              (isNum(tr.realized) ? '<span class="pf-tr-real ' + pctClass(tr.realized) + '">' + esc(fmtSignedMoney(tr.realized, cur)) + "</span>" : '<span class="pf-tr-real"></span>') +
              undoBtn +
            "</div>";
          }).join("") + "</div>" +
        "</div>"
      ) : "";

      var fieldsHtml = isDivMode
        ? (
          '<div class="pf-field-row">' +
            '<label class="pf-field"><span>税后分红金额（' + esc(curPrefix(cur)) + " " + esc(cur) + '）</span><input id="pf-tr-div-amount" class="pf-input" type="number" step="any" min="0" required placeholder="例如 180"></label>' +
            '<label class="pf-field"><span>到账日期</span><input id="pf-tr-date" class="pf-input" type="date" value="' + esc(todayYmd()) + '"></label>' +
          "</div>" +
          '<label class="pf-field"><span>分红备注（可选）</span><input id="pf-tr-note" class="pf-input" type="text" maxlength="60" placeholder="例如：2026年中期派息 / 季度现金股息"></label>'
        )
        : (
          '<div class="pf-field-row">' +
            '<label class="pf-field"><span>成交股数</span><input id="pf-tr-shares" class="pf-input" type="number" step="any" min="0" required placeholder="' + (modalTradeSide === "sell" && existing ? ("最多 " + fmtShares(existing.shares)) : "例如 50") + '"></label>' +
            '<label class="pf-field"><span>成交单价（' + esc(curPrefix(cur)) + " " + esc(cur) + '）</span><input id="pf-tr-price" class="pf-input" type="number" step="any" min="0" required placeholder="' + (isNum(info.price) ? esc(info.price) : "例如 120") + '" value="' + (isNum(info.price) ? esc(info.price) : "") + '"></label>' +
          "</div>" +
          '<div class="pf-field-row">' +
            '<label class="pf-field"><span>成交日期</span><input id="pf-tr-date" class="pf-input" type="date" value="' + esc(todayYmd()) + '"></label>' +
            '<label class="pf-field"><span>手续费（可选，' + esc(cur) + '）</span><input id="pf-tr-fee" class="pf-input" type="number" step="any" min="0" placeholder="0"></label>' +
          "</div>" +
          '<label class="pf-field"><span>交易备注（可选）</span><input id="pf-tr-note" class="pf-input" type="text" maxlength="60" placeholder="例如：财报前减仓 / 回踩均线加仓"></label>'
        );

      var curCashVal = isNum(meta.cash[cur]) ? meta.cash[cur] : 0;
      var cashLinkHtml = '<label class="pf-check"><input id="pf-tr-link-cash" type="checkbox"> <span>同步变动 ' + esc(cur) + ' 现金余额（当前 ' + esc(fmtMoney(curCashVal, cur)) + '，' + (modalTradeSide === "buy" ? "买入自动扣减" : "卖出/分红自动增加") + "）</span></label>";
      var submitTxt = isDivMode ? "确认记入分红" : (modalTradeSide === "buy" ? "确认买入" : "确认卖出");

      m.innerHTML = '<div class="em-backdrop" data-pf-close="1"></div>' +
        '<div class="em-dialog wl-dialog pf-dialog" role="dialog" aria-modal="true" aria-label="分批交易与分红记账">' +
          '<div class="em-head">' +
            '<div><h3>' + (isDivMode ? "记一笔现金分红" : "记一笔交易") + '</h3><div class="muted small">' + esc(curPosLine) + "</div></div>" +
            '<button type="button" class="em-close" data-pf-close="1" aria-label="关闭">✕</button>' +
          "</div>" +
          '<form id="pf-trade-form" class="em-body pf-form">' +
            msgHtml +
            '<label class="pf-field"><span>选择股票</span><select id="pf-sel-ticker" class="pf-input">' + optsHtml + "</select></label>" +
            renderCustomTickerBar() +
            '<div class="pf-side-row">' +
              '<div class="seg" role="group" aria-label="交易方向">' +
                '<button type="button" data-pf-trade-side="buy" aria-pressed="' + (modalTradeSide === "buy") + '">买入 / 加仓</button>' +
                '<button type="button" data-pf-trade-side="sell" aria-pressed="' + (modalTradeSide === "sell") + '"' + (canSell ? "" : " disabled") + '>卖出 / 减仓</button>' +
                '<button type="button" data-pf-trade-side="dividend" aria-pressed="' + isDivMode + '">现金分红</button>' +
              "</div>" +
              '<span class="muted small">' + (isDivMode ? "税后实收到账（不改动持股与均价）" : "加权移动平均成本法") + "</span>" +
            "</div>" +
            fieldsHtml +
            cashLinkHtml +
            '<div id="pf-tr-preview" class="pf-preview"></div>' +
            '<div class="pf-form-foot">' +
              '<span></span>' +
              '<div class="pf-form-right">' +
                '<button type="button" class="btn" data-pf-close="1">关闭</button>' +
                '<button type="submit" class="btn btn-primary">' + submitTxt + "</button>" +
              "</div>" +
            "</div>" +
            ledgerHtml +
          "</form>" +
        "</div>";
      updateTradePreview();
      return;
    }

    m.innerHTML = '<div class="em-backdrop" data-pf-close="1"></div>' +
      '<div class="em-dialog wl-dialog pf-dialog" role="dialog" aria-modal="true" aria-label="持仓管理">' +
        '<div class="em-head">' +
          '<div><h3>' + (existing ? "编辑持仓" : "录入持仓") + '</h3><div class="muted small">仅保存在当前浏览器本地 · 最新价：' + (isNum(info.price) ? esc(fmtUnitPrice(info.price, cur)) : "待加载") + "</div></div>" +
          '<button type="button" class="em-close" data-pf-close="1" aria-label="关闭">✕</button>' +
        "</div>" +
        '<form id="pf-form" class="em-body pf-form">' +
          msgHtml +
          '<label class="pf-field"><span>选择股票</span><select id="pf-sel-ticker" class="pf-input">' + optsHtml + "</select></label>" +
          renderCustomTickerBar() +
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
  function openModalWithFocus(focusSelector) {
    renderModal();
    modalEl.hidden = false;
    document.documentElement.classList.add("earn-lock");
    var el = (focusSelector && modalEl.querySelector(focusSelector)) || modalEl.querySelector(".em-close");
    if (el) setTimeout(function () { el.focus(); }, 20);
  }
  function openEditModal(ticker) {
    pfLastFocus = document.activeElement;
    modalMode = "edit";
    modalTicker = normTicker(ticker);
    modalMsg = { text: "", kind: "" };
    openModalWithFocus("#pf-in-shares");
  }
  function openTradeModal(ticker, initialSide) {
    pfLastFocus = document.activeElement;
    modalMode = "trade";
    modalTicker = normTicker(ticker);
    modalTradeSide = (initialSide === "sell" || initialSide === "dividend") ? initialSide : "buy";
    modalMsg = { text: "", kind: "" };
    openModalWithFocus(modalTradeSide === "dividend" ? "#pf-tr-div-amount" : "#pf-tr-shares");
  }
  function openCashModal() {
    pfLastFocus = document.activeElement;
    modalMode = "cash";
    modalMsg = { text: "", kind: "" };
    openModalWithFocus("#pf-cash-USD");
  }
  function openSyncModal() {
    pfLastFocus = document.activeElement;
    modalMode = "sync";
    modalMsg = { text: "", kind: "" };
    openModalWithFocus(".em-close");
  }
  function openSnapsModal() {
    pfLastFocus = document.activeElement;
    modalMode = "snaps";
    modalMsg = { text: "", kind: "" };
    openModalWithFocus("#pf-snap-total");
  }
  function openLedgerModal(ticker) {
    pfLastFocus = document.activeElement;
    modalMode = "ledger";
    modalLedgerTicker = normTicker(ticker || "");
    modalLedgerSide = "all";
    modalMsg = { text: "", kind: "" };
    openModalWithFocus(".em-close");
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
    var baseBtn = e.target.closest("[data-pf-base-cur]");
    if (baseBtn) {
      e.stopPropagation();
      var bc = baseBtn.getAttribute("data-pf-base-cur");
      if (bc && setBaseCurrency(bc)) {
        if (window.StockDash && window.StockDash.render) window.StockDash.render();
      }
      return;
    }
    var rangeBtn = e.target.closest("[data-pf-curve-range]");
    if (rangeBtn) {
      e.stopPropagation();
      var rid = rangeBtn.getAttribute("data-pf-curve-range");
      if (rid && setCurveRange(rid)) {
        if (window.StockDash && window.StockDash.render) window.StockDash.render();
      }
      return;
    }
    var sortBtn = e.target.closest("[data-pf-sort]");
    if (sortBtn) {
      e.stopPropagation();
      var sk = sortBtn.getAttribute("data-pf-sort");
      if (sk && setSort(sk)) {
        if (window.StockDash && window.StockDash.render) window.StockDash.render();
      }
      return;
    }
    var benchBtn = e.target.closest("[data-pf-bench]");
    if (benchBtn) {
      e.stopPropagation();
      var bid = benchBtn.getAttribute("data-pf-bench");
      if (bid && setBenchmark(bid)) {
        if (bid !== "NONE") fetchBenchmarkBars(bid);
        if (window.StockDash && window.StockDash.render) window.StockDash.render();
      }
      return;
    }
    var togCurveBtn = e.target.closest("[data-pf-toggle-curve]");
    if (togCurveBtn) {
      e.stopPropagation();
      meta.curveCollapsed = !meta.curveCollapsed;
      saveMeta();
      if (!meta.curveCollapsed && meta.bench && meta.bench !== "NONE" && snapshots.length >= 2) {
        fetchBenchmarkBars(meta.bench);
      }
      if (window.StockDash && window.StockDash.render) window.StockDash.render();
      return;
    }
    var togDiagBtn = e.target.closest("[data-pf-toggle-diag]");
    if (togDiagBtn) {
      e.stopPropagation();
      meta.diagCollapsed = !meta.diagCollapsed;
      saveMeta();
      if (!meta.diagCollapsed) ensureDiagRef(computeGroups());
      if (window.StockDash && window.StockDash.render) window.StockDash.render();
      return;
    }
    var divOpenBtn = e.target.closest("[data-pf-div-open]");
    if (divOpenBtn) {
      e.stopPropagation();
      var divTk = divOpenBtn.getAttribute("data-pf-div-open");
      openTradeModal(divTk && divTk !== "1" ? divTk : "", "dividend");
      return;
    }
    var ledgerBtn = e.target.closest("[data-pf-ledger]");
    if (ledgerBtn) {
      e.stopPropagation();
      var ltk = ledgerBtn.getAttribute("data-pf-ledger");
      openLedgerModal(ltk && ltk !== "1" ? ltk : "");
      return;
    }
    var snapsBtn = e.target.closest("[data-pf-snaps]");
    if (snapsBtn) {
      e.stopPropagation();
      openSnapsModal();
      return;
    }
    var cashBtn = e.target.closest("[data-pf-cash]");
    if (cashBtn) {
      e.stopPropagation();
      openCashModal();
      return;
    }
    var tradeBtn = e.target.closest("[data-pf-trade]");
    if (tradeBtn) {
      e.stopPropagation();
      openTradeModal(tradeBtn.getAttribute("data-pf-trade") || "");
      return;
    }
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

  // 净值曲线十字准星交互（委托至 document，非曲线活跃期零 DOM 查询）
  var activeCurveSvg = null;
  document.addEventListener("mousemove", function (e) {
    if (!lastRenderedCurve && !activeCurveSvg) return;
    var svg = e.target && e.target.closest ? e.target.closest(".pf-curve-svg") : null;
    if (svg) {
      activeCurveSvg = svg;
      updateCurveHover(svg, e.clientX);
    } else if (activeCurveSvg) {
      resetCurveHover(activeCurveSvg);
      activeCurveSvg = null;
    }
  });
  document.addEventListener("touchmove", function (e) {
    if (!lastRenderedCurve && !activeCurveSvg) return;
    var svg = e.target && e.target.closest ? e.target.closest(".pf-curve-svg") : null;
    if (svg && e.touches && e.touches[0]) {
      activeCurveSvg = svg;
      updateCurveHover(svg, e.touches[0].clientX);
    }
  }, { passive: true });
  document.addEventListener("touchend", function () {
    if (activeCurveSvg) {
      resetCurveHover(activeCurveSvg);
      activeCurveSvg = null;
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
    normInputTicker: normInputTicker,
    getAll: getAll,
    get: get,
    set: set,
    remove: remove,
    clearAll: clearAll,
    getMeta: getMeta,
    setBaseCurrency: setBaseCurrency,
    setCashMap: setCashMap,
    getSnapshots: getSnapshots,
    upsertSnapshot: upsertSnapshot,
    removeSnapshot: removeSnapshot,
    setBenchmark: setBenchmark,
    setCurveRange: setCurveRange,
    setSort: setSort,
    buildEquityCurve: buildEquityCurve,
    recordTrade: recordTrade,
    deleteTrade: deleteTrade,
    getAllTrades: getAllTrades,
    exportTradesCsv: exportTradesCsv,
    getFxRates: getFxRates,
    convertAmount: convertAmount,
    exportData: exportData,
    exportMeta: exportMeta,
    importMeta: importMeta,
    importData: importData,
    computeGroups: computeGroups,
    computeSummary: computeSummary,
    computeDiagnostics: computeDiagnostics,
    renderOverviewPanel: renderOverviewPanel,
    renderStockStrip: renderStockStrip,
    renderStockActionBtn: renderStockActionBtn,
    openEditModal: openEditModal,
    openTradeModal: openTradeModal,
    openCashModal: openCashModal,
    openSyncModal: openSyncModal,
    openSnapsModal: openSnapsModal,
    openLedgerModal: openLedgerModal
  };
})();
