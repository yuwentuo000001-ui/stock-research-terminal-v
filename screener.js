/* 全美股、全 A 股 & 全港股公司筛选与对比卡片模块（#screener）
 * 数据全部来自官方/权威公开来源，零编造：
 *   美股：
 *     1. data/universe.json：NASDAQ Trader 全美股名单（NASDAQ / NYSE / AMEX）
 *     2. data/us_screener.json：SEC EDGAR 官方 XBRL Frames API（最近完整年度现金流、营收、利润、毛利、资产负债等）
 *     3. data/sec_cik.json & data/sec_xbrl_shards/*.json：SEC 官方 CIK 映射与公司级 XBRL 补充
 *     4. https://data.sec.gov/submissions/CIK{cik}.json：浏览器按需直连 SEC EDGAR 官方接口，获取 SIC 行业分类与最新 10-K/20-F 原文链接
 *     5. https://datacenter-web.eastmoney.com/api/data/v1/get：浏览器按需直连东方财富美股 F10 接口，获取核心业务/产品构成、最新季报利润率、分红与 SEC 13F 机构/主要股东持仓占比
 *     6. https://web.ifzq.gtimg.cn/appstock/app/usfqkline/get：浏览器按需直连腾讯证券获取美股 6–12 个月前复权日 K 线
 *   A 股：
 *     1. data/universe.json：巨潮资讯（CNINFO）沪深京全 A 股名单（上交所 SSE / 深交所 SZSE / 北交所 BSE）
 *     2. data/cn_screener.json：东方财富数据中心全市场 A 股年报三表与业绩报表标准销售毛利率（源自沪深北交易所经审计年报）
 *     3. https://datacenter-web.eastmoney.com/api/data/v1/get：浏览器按需直连，获取核心业务/主营构成、最新报告期销售毛利率与销售净利率、分红方案及前五大股东/流通股东持仓占比
 *     4. https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get：浏览器按需直连，获取 6–12 个月前复权日 K 线
 *   港股：
 *     1. data/universe.json：港交所（HKEX）全港股名单
 *     2. data/hk_screener.json：东方财富港股 F10 年报主要财务指标与现金流量表（按报告期汇率统一折算为人民币 CNY 便于横向对比；每股派息为港元）
 *     3. https://datacenter-web.eastmoney.com/api/data/v1/get：浏览器按需直连港股 F10，获取核心业务/产品构成、最新报告期利润率、分红派息记录与主要股东持仓占比
 *     4. https://web.ifzq.gtimg.cn/appstock/app/hkfqkline/get：浏览器按需直连腾讯证券获取港股 6–12 个月前复权日 K 线
 * 仅在用户进入「公司筛选」Tab 时按需懒加载当前市场数据，不影响首页首屏加载速度。
 */
(function () {
  "use strict";

  var LS_CARDS = "stockdash.screener.cards.v1";
  var LS_CN_CARDS = "stockdash.screener.cn.cards.v1";
  var LS_HK_CARDS = "stockdash.screener.hk.cards.v1";
  var LS_MARKET = "stockdash.screener.market.v1";
  var SS_SUBS = "stockdash.screener.subs.v2";
  var SS_CN_EXT = "stockdash.screener.cn.ext.v1";
  var SS_US_EXT = "stockdash.screener.us.ext.v1";
  var SS_HK_EXT = "stockdash.screener.hk.ext.v1";
  var CN_EXT_TTL = 30 * 60 * 1000;
  var EM_DC_API = "https://datacenter-web.eastmoney.com/api/data/v1/get";
  var DEFAULT_CARDS = ["NVDA", "INTC", "ORCL", "TSLA", "AAPL"];
  var DEFAULT_CN_CARDS = ["600519.SS", "300750.SZ", "002594.SZ", "600036.SS", "000333.SZ"];
  var DEFAULT_HK_CARDS = ["0700.HK", "9988.HK", "0941.HK", "0388.HK", "1810.HK"];

  var store = {
    universeLoading: null,
    universeLoaded: false,
    universeUpdatedAt: "",
    t2s: {},             // 繁体 -> 简体单字映射（来自 universe.json）

    // 美股（US）状态
    loading: false,
    loaded: false,
    error: null,
    meta: null,
    usList: [],          // [{ sym, zh, en, ex, hay }]
    usBySym: {},         // sym -> item
    finBySym: {},        // sym -> normalized financial object
    finRows: [],         // array of normalized financial objects (sorted)
    dedupCounts: null,
    cikMap: {},          // sym -> 10-digit CIK
    subs: {},            // cik10 -> { status, sic, sicDesc, entityName, state, form10k, filingDate10k, url10k }
    shardLoaded: {},     // shardKey -> Promise
    shardData: {},       // sym -> normalized financial object from local shard
    usExt: {},           // sym -> { status, ts, industry, mainBiz, bizDate, bizItems, latestDate, latestGm, latestNm, dpsTtm, divRate, latestDiv, divHistory, divPaused, instHolders, majorHolders, klineStatus, kline }

    // A 股（CN）状态
    cnLoading: false,
    cnLoaded: false,
    cnError: null,
    cnMeta: null,
    cnList: [],          // [{ sym, code, zh, en, ex, hay }]
    cnBySym: {},         // sym -> item
    cnFinBySym: {},      // sym -> normalized financial object
    cnFinRows: [],       // array of normalized financial objects (sorted)
    cnCounts: null,
    cnExt: {},           // sym -> { status, ts, mainBiz, bizDate, bizItems, latestPeriod, latestDate, latestGm, latestNm, latestPnm, latestDiv, divHistory, ttmDivPerShare, ttmHasBonusShare, holders, freeHolders, klineStatus, kline }

    // 港股（HK）状态
    hkLoading: false,
    hkLoaded: false,
    hkError: null,
    hkMeta: null,
    hkList: [],          // [{ sym, code, code4, zh, en, ex, hay }]
    hkBySym: {},         // sym -> item
    hkFinBySym: {},      // sym -> normalized financial object
    hkFinRows: [],       // array of normalized financial objects (sorted)
    hkCounts: null,
    hkExt: {}            // sym -> { status, ts, industry, mainBiz, bizDate, bizItems, latestPeriod, latestDate, latestGm, latestNm, dpsHkd, divRate, latestDiv, divHistory, divPaused, directHolders, allHolders, klineStatus, kline }
  };

  var ui = {
    market: "US",        // US | CN | HK
    query: "",
    searchOpen: false,
    cfFilter: "all",     // all | ocf_pos | ocf_neg | fcf_pos | fcf_neg
    exFilter: "all",     // US: all|NASDAQ|NYSE|AMEX ; CN: all|SSE|SZSE|BSE ; HK: all|non_fin|fin
    profFilter: "all",   // all | ni_pos | ni_neg | rev_up
    indFilter: "all",    // all | 具体行业名称（CN / HK）
    qualFilter: "all",   // all | gm_35 | nm_15 | dta_50 | roe_15 | div_3
    sortBy: "ocf_desc",  // ocf_desc | ocf_asc | fcf_desc | fcf_asc | rev_desc | yoy_desc | gm_desc | nm_desc | dta_asc | roe_desc | div_desc
    advOpen: false,      // 高级筛选折叠状态（默认折叠，保持界面清爽）
    resultsOpen: false,  // 筛选结果列表折叠状态（选择筛选条件时自动展开）
    resultsLimit: 12,
    expandedCards: {},   // sym -> true（单张卡片详细指标展开状态）
    cnHolderMode: {},    // sym -> "all" | "free"（A 股 Top5 持仓占比口径：总股本股东 / 流通股东）
    cnPanel: {},         // sym -> "" | "kline" | "holders" | "div"（A 股卡片内原地展开的子面板）
    cnKlineRange: {},    // sym -> "6M" | "12M"（A 股卡片内 K 线时间窗口）
    usHolderMode: {},    // sym -> "inst" | "major"（美股 Top5 持仓占比口径：SEC 13F 机构 / DEF 14A 主要股东）
    usPanel: {},         // sym -> "" | "kline" | "holders" | "div"（美股卡片内原地展开的子面板）
    usKlineRange: {},    // sym -> "6M" | "12M"（美股卡片内 K 线时间窗口）
    hkHolderMode: {},    // sym -> "direct" | "all"（港股 Top5 持仓口径：直接持股去重 / 全部权益披露）
    hkPanel: {},         // sym -> "" | "kline" | "holders" | "div"（港股卡片内原地展开的子面板）
    hkKlineRange: {},    // sym -> "6M" | "12M"（港股卡片内 K 线时间窗口）
    cards: null,         // string[]（美股已选）
    cnCards: null,       // string[]（A股已选）
    hkCards: null,       // string[]（港股已选）
    host: null
  };

  try {
    var savedMk = localStorage.getItem(LS_MARKET);
    if (savedMk === "CN" || savedMk === "US" || savedMk === "HK") ui.market = savedMk;
  } catch (e) {}

  // ---------------------------------------------------------------- utils
  function esc(s) {
    return String(s === null || s === undefined ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function isNum(v) { return typeof v === "number" && isFinite(v); }
  function safeUrl(u) {
    var SD = window.StockDash;
    return SD && SD.safeUrl ? SD.safeUrl(u) : (/^https?:\/\//i.test(String(u || "")) ? u : "#");
  }
  function isCnMarket() { return ui.market === "CN"; }
  function isHkMarket() { return ui.market === "HK"; }
  function isCnSym(sym) { return /\.(SS|SZ|BJ)$/i.test(String(sym || "")); }
  function isHkSym(sym) { return /\.HK$/i.test(String(sym || "")); }

  function hkCode5Of(sym) {
    var s = String(sym || "").trim().toUpperCase().replace(/\.HK$/i, "");
    if (!/^\d+$/.test(s)) return "";
    while (s.length < 5) s = "0" + s;
    return s;
  }
  function hkCode4Of(sym) {
    var s = String(sym || "").trim().toUpperCase().replace(/\.HK$/i, "").replace(/^0+/, "");
    if (!s) return "0000";
    while (s.length < 4) s = "0" + s;
    return s;
  }
  function hkSecuCode(sym) {
    var c5 = hkCode5Of(sym);
    return c5 ? (c5 + ".HK") : "";
  }
  function hkexNewsUrl() {
    return "https://www1.hkexnews.hk/search/titlesearch.xhtml?lang=zh";
  }
  function hkEastmoneyUrl(sym) {
    var c5 = hkCode5Of(sym);
    return c5 ? ("https://quote.eastmoney.com/hk/" + encodeURIComponent(c5) + ".html") : "https://quote.eastmoney.com/";
  }

  function toSimp(s) {
    var str = String(s || "");
    if (!str || !store.t2s) return str;
    var out = "";
    for (var i = 0; i < str.length; i++) {
      var ch = str.charAt(i);
      out += store.t2s[ch] || ch;
    }
    return out;
  }

  function fmtUsd(v, signed) {
    if (!isNum(v)) return "—";
    var abs = Math.abs(v);
    var sign = v < 0 ? "−" : (signed && v > 0 ? "+" : "");
    if (abs >= 1e12) return sign + "$" + (abs / 1e12).toFixed(2) + "T";
    if (abs >= 1e9) return sign + "$" + (abs / 1e9).toFixed(2) + "B";
    if (abs >= 1e6) return sign + "$" + (abs / 1e6).toFixed(abs >= 1e8 ? 1 : 2) + "M";
    if (abs >= 1e3) return sign + "$" + (abs / 1e3).toFixed(1) + "K";
    return sign + "$" + Math.round(abs).toLocaleString("en-US");
  }

  function fmtCny(v, signed) {
    if (!isNum(v)) return "—";
    var abs = Math.abs(v);
    var sign = v < 0 ? "−" : (signed && v > 0 ? "+" : "");
    if (abs >= 1e12) return sign + "¥" + (abs / 1e12).toFixed(2) + "万亿";
    if (abs >= 1e8) {
      var yi = abs / 1e8;
      var txt = yi >= 1000 ? yi.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 })
        : yi >= 100 ? yi.toFixed(1)
        : yi.toFixed(2);
      return sign + "¥" + txt + "亿";
    }
    if (abs >= 1e4) {
      var wan = abs / 1e4;
      var wtxt = wan >= 1000 ? Math.round(wan).toLocaleString("en-US") : wan.toFixed(1);
      return sign + "¥" + wtxt + "万";
    }
    return sign + "¥" + Math.round(abs).toLocaleString("en-US");
  }

  function fmtAmt(v, signed, cur) {
    if (!isNum(v)) return "—";
    if (cur === "CNY") return fmtCny(v, signed);
    if (!cur || cur === "USD") return fmtUsd(v, signed);
    var abs = Math.abs(v), sign = v < 0 ? "−" : (signed && v > 0 ? "+" : "");
    if (abs >= 1e9) return sign + (abs / 1e9).toFixed(2) + "B " + cur;
    if (abs >= 1e6) return sign + (abs / 1e6).toFixed(1) + "M " + cur;
    if (abs >= 1e3) return sign + (abs / 1e3).toFixed(0) + "K " + cur;
    return sign + Math.round(abs).toLocaleString("en-US") + " " + cur;
  }

  function fmtPct(v, signed) {
    if (!isNum(v)) return "—";
    var sign = v < 0 ? "−" : (signed && v > 0 ? "+" : "");
    return sign + Math.abs(v).toFixed(1) + "%";
  }

  function cikUrl(cik) {
    if (!cik) return "https://www.sec.gov/edgar/searchedgar/companysearch";
    return "https://www.sec.gov/edgar/browse/?CIK=" + encodeURIComponent(cik);
  }

  function cnCodeOf(sym) {
    return String(sym || "").toUpperCase().replace(/\.(SS|SZ|BJ)$/i, "");
  }

  function cnExLabel(ex, sym) {
    var e = String(ex || "").toUpperCase();
    var s = String(sym || "").toUpperCase();
    if (e === "SSE" || /\.SS$/.test(s)) return "上交所";
    if (e === "SZSE" || /\.SZ$/.test(s)) return "深交所";
    if (e === "BSE" || /\.BJ$/.test(s)) return "北交所";
    return e || "A股";
  }

  function cninfoUrl(code) {
    var c = cnCodeOf(code);
    if (!c) return "https://www.cninfo.com.cn/new/index";
    return "https://www.cninfo.com.cn/new/fulltextSearch?notautosubmit=&keyWord=" + encodeURIComponent(c);
  }

  function eastmoneyUrl(sym, ex) {
    var code = cnCodeOf(sym);
    if (!code) return "https://quote.eastmoney.com/";
    var e = String(ex || "").toUpperCase();
    var pfx = (e === "SSE" || /\.SS$/i.test(sym) || /^6/.test(code)) ? "sh"
      : ((e === "BSE" || /\.BJ$/i.test(sym) || /^[489]/.test(code)) ? "bj" : "sz");
    return "https://quote.eastmoney.com/" + pfx + encodeURIComponent(code) + ".html";
  }

  function tickerVariants(sym) {
    var s = String(sym || "").trim().toUpperCase();
    var out = [s];
    [[".", "-"], ["-", "."], ["/", "-"], ["/", "."]].forEach(function (p) {
      if (s.indexOf(p[0]) >= 0) {
        var v = s.split(p[0]).join(p[1]);
        if (out.indexOf(v) < 0) out.push(v);
      }
    });
    return out;
  }

  function lookupCik(sym) {
    var fin = store.finBySym[sym];
    if (fin && fin.cik) return fin.cik;
    var vs = tickerVariants(sym);
    for (var i = 0; i < vs.length; i++) {
      if (store.cikMap[vs[i]]) return store.cikMap[vs[i]];
    }
    return "";
  }

  // ---------------------------------------------------------------- persistence
  function loadCardsFor(market) {
    var mk = market === "CN" ? "CN" : market === "HK" ? "HK" : "US";
    if (mk === "CN" && ui.cnCards !== null) return ui.cnCards;
    if (mk === "HK" && ui.hkCards !== null) return ui.hkCards;
    if (mk === "US" && ui.cards !== null) return ui.cards;
    var key = mk === "CN" ? LS_CN_CARDS : mk === "HK" ? LS_HK_CARDS : LS_CARDS;
    var def = mk === "CN" ? DEFAULT_CN_CARDS : mk === "HK" ? DEFAULT_HK_CARDS : DEFAULT_CARDS;
    function assign(arr) {
      if (mk === "CN") ui.cnCards = arr;
      else if (mk === "HK") ui.hkCards = arr;
      else ui.cards = arr;
      return arr;
    }
    try {
      var raw = localStorage.getItem(key);
      if (raw === null) {
        assign(def.slice());
        saveCardsFor(mk);
        return def.slice();
      }
      var parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        var seen = {}, clean = [];
        parsed.forEach(function (x) {
          var s = String(x || "").trim().toUpperCase();
          if (s && !seen[s]) { seen[s] = true; clean.push(s); }
        });
        return assign(clean);
      }
    } catch (e) {}
    return assign(def.slice());
  }

  function saveCardsFor(market) {
    var mk = market === "CN" ? "CN" : market === "HK" ? "HK" : "US";
    var key = mk === "CN" ? LS_CN_CARDS : mk === "HK" ? LS_HK_CARDS : LS_CARDS;
    var list = mk === "CN" ? ui.cnCards : mk === "HK" ? ui.hkCards : ui.cards;
    try { localStorage.setItem(key, JSON.stringify(list || [])); } catch (e) {}
  }

  function loadCards() { return loadCardsFor(ui.market); }
  function saveCards() { saveCardsFor(ui.market); }

  function loadSubsCache() {
    try {
      var raw = sessionStorage.getItem(SS_SUBS);
      if (raw) {
        var obj = JSON.parse(raw);
        if (obj && typeof obj === "object") {
          // [FIX-H4] 原先直接恢复整个 sessionStorage 对象（包含并发期间写入的 status:"loading"），导致刷新页面后对应卡片永久跳过请求并卡在加载中
          var clean = {};
          Object.keys(obj).forEach(function (k) {
            if (obj[k] && obj[k].status === "ok") clean[k] = obj[k];
          });
          store.subs = clean;
        }
      }
    } catch (e) {}
  }

  function saveSubsCache() {
    try {
      // [FIX-H4] 仅持久化已完成的 status:"ok" 条目，避免把进行中的 loading 状态序列化到 sessionStorage
      var persist = {};
      var okKeys = Object.keys(store.subs).filter(function (k) {
        return store.subs[k] && store.subs[k].status === "ok";
      });
      if (okKeys.length > 160) okKeys = okKeys.slice(okKeys.length - 160);
      okKeys.forEach(function (k) { persist[k] = store.subs[k]; });
      sessionStorage.setItem(SS_SUBS, JSON.stringify(persist));
    } catch (e) {}
  }

  function loadCnExtCache() {
    try {
      var raw = sessionStorage.getItem(SS_CN_EXT);
      if (!raw) return;
      var obj = JSON.parse(raw);
      if (!obj || typeof obj !== "object") return;
      var now = Date.now();
      var clean = {};
      Object.keys(obj).forEach(function (k) {
        var v = obj[k];
        if (v && v.status === "ok" && isNum(v.ts) && (now - v.ts) < CN_EXT_TTL) {
          clean[k] = v;
        }
      });
      store.cnExt = clean;
    } catch (e) {}
  }

  function compactExtForStorage(entry) {
    if (!entry || typeof entry !== "object") return entry;
    var copy = {};
    Object.keys(entry).forEach(function (k) {
      if (k === "kline") return;
      copy[k] = entry[k];
    });
    if (!isNum(copy.lastClose) && Array.isArray(entry.kline) && entry.kline.length) {
      var lc = entry.kline[entry.kline.length - 1].c;
      if (isNum(lc) && lc > 0) copy.lastClose = lc;
    }
    copy.klineStatus = "idle";
    copy.kline = [];
    return copy;
  }

  function saveCnExtCache() {
    try {
      var persist = {};
      var okKeys = Object.keys(store.cnExt).filter(function (k) {
        return store.cnExt[k] && store.cnExt[k].status === "ok";
      });
      if (okKeys.length > 40) okKeys = okKeys.slice(okKeys.length - 40);
      okKeys.forEach(function (k) { persist[k] = compactExtForStorage(store.cnExt[k]); });
      sessionStorage.setItem(SS_CN_EXT, JSON.stringify(persist));
    } catch (e) {}
  }

  function loadUsExtCache() {
    try {
      var raw = sessionStorage.getItem(SS_US_EXT);
      if (!raw) return;
      var obj = JSON.parse(raw);
      if (!obj || typeof obj !== "object") return;
      var now = Date.now();
      var clean = {};
      Object.keys(obj).forEach(function (k) {
        var v = obj[k];
        if (v && v.status === "ok" && isNum(v.ts) && (now - v.ts) < CN_EXT_TTL) {
          clean[k] = v;
        }
      });
      store.usExt = clean;
    } catch (e) {}
  }

  function saveUsExtCache() {
    try {
      var persist = {};
      var okKeys = Object.keys(store.usExt).filter(function (k) {
        return store.usExt[k] && store.usExt[k].status === "ok";
      });
      if (okKeys.length > 40) okKeys = okKeys.slice(okKeys.length - 40);
      okKeys.forEach(function (k) { persist[k] = compactExtForStorage(store.usExt[k]); });
      sessionStorage.setItem(SS_US_EXT, JSON.stringify(persist));
    } catch (e) {}
  }

  function loadHkExtCache() {
    try {
      var raw = sessionStorage.getItem(SS_HK_EXT);
      if (!raw) return;
      var obj = JSON.parse(raw);
      if (!obj || typeof obj !== "object") return;
      var now = Date.now();
      var clean = {};
      Object.keys(obj).forEach(function (k) {
        var v = obj[k];
        if (v && v.status === "ok" && isNum(v.ts) && (now - v.ts) < CN_EXT_TTL) {
          clean[k] = v;
        }
      });
      store.hkExt = clean;
    } catch (e) {}
  }

  function saveHkExtCache() {
    try {
      var persist = {};
      var okKeys = Object.keys(store.hkExt).filter(function (k) {
        return store.hkExt[k] && store.hkExt[k].status === "ok";
      });
      if (okKeys.length > 40) okKeys = okKeys.slice(okKeys.length - 40);
      okKeys.forEach(function (k) { persist[k] = compactExtForStorage(store.hkExt[k]); });
      sessionStorage.setItem(SS_HK_EXT, JSON.stringify(persist));
    } catch (e) {}
  }

  function hasCard(sym) {
    return loadCards().indexOf(sym) >= 0;
  }

  function addCard(sym) {
    var s = String(sym || "").trim().toUpperCase();
    if (!s) return false;
    var list = loadCards();
    if (list.indexOf(s) >= 0) return false;
    list.unshift(s); // 新添加的置顶，方便用户立刻看到
    if (isCnMarket()) ui.cnCards = list;
    else if (isHkMarket()) ui.hkCards = list;
    else ui.cards = list;
    saveCards();
    if (isCnMarket() || isCnSym(s)) enrichCnCard(s);
    else if (isHkMarket() || isHkSym(s)) enrichHkCard(s);
    else enrichCard(s);
    redraw();
    return true;
  }

  function removeCard(sym) {
    var s = String(sym || "").trim().toUpperCase();
    var list = loadCards();
    var idx = list.indexOf(s);
    if (idx < 0) return false;
    list.splice(idx, 1);
    delete ui.expandedCards[s];
    delete ui.cnHolderMode[s];
    delete ui.cnPanel[s];
    delete ui.cnKlineRange[s];
    delete ui.usHolderMode[s];
    delete ui.usPanel[s];
    delete ui.usKlineRange[s];
    delete ui.hkHolderMode[s];
    delete ui.hkPanel[s];
    delete ui.hkKlineRange[s];
    if (isCnMarket()) ui.cnCards = list;
    else if (isHkMarket()) ui.hkCards = list;
    else ui.cards = list;
    saveCards();
    redraw();
    return true;
  }

  // ---------------------------------------------------------------- data loading (lazy on #screener)
  function fetchJson(url) {
    // [FIX-B4] 修复缺少局部变量声明 var SD = window.StockDash 导致 ReferenceError 卡死筛选页的问题
    var SD = window.StockDash;
    if (SD && typeof SD.fetchJson === "function") return SD.fetchJson(url);
    return fetch(url, { cache: "no-cache" }).then(function (r) {
      if (!r.ok) throw new Error(url + " HTTP " + r.status);
      return r.json();
    });
  }

  function ensureUniverse() {
    if (store.universeLoaded) return Promise.resolve();
    if (store.universeLoading) return store.universeLoading;
    store.universeLoading = fetchJson("data/universe.json").then(function (uni) {
      uni = uni || {};
      store.universeUpdatedAt = uni.updatedAt || "";
      var t2sStr = typeof uni.t2s === "string" ? uni.t2s : "";
      var t2sMap = {};
      for (var i = 0; i + 1 < t2sStr.length; i += 2) {
        t2sMap[t2sStr.charAt(i)] = t2sStr.charAt(i + 1);
      }
      store.t2s = t2sMap;

      var aliases = uni.aliases || {};
      var usList = [], usBySym = {};
      var cnList = [], cnBySym = {};
      var hkList = [], hkBySym = {};
      (uni.rows || []).forEach(function (r) {
        if (!r || r.length < 5) return;
        var mk = r[4];
        var sym = String(r[0] || "").toUpperCase();
        var zh = r[1] || "";
        var en = r[2] || "";
        var ex = r[3] || "";
        var al = aliases[sym] || [];
        if (mk === "US") {
          var uItem = {
            sym: sym,
            zh: zh,
            en: en,
            ex: ex,
            hay: (sym + " " + zh + " " + en + " " + al.join(" ")).toLowerCase()
          };
          usList.push(uItem);
          usBySym[sym] = uItem;
        } else if (mk === "CN") {
          var code = cnCodeOf(sym);
          var cItem = {
            sym: sym,
            code: code,
            zh: zh,
            en: en,
            ex: ex,
            hay: (sym + " " + code + " " + zh + " " + en + " " + al.join(" ")).toLowerCase()
          };
          cnList.push(cItem);
          cnBySym[sym] = cItem;
        } else if (mk === "HK") {
          var code5 = hkCode5Of(sym);
          var code4 = hkCode4Of(sym);
          var hItem = {
            sym: sym,
            code: code5,
            code4: code4,
            zh: zh,
            en: en,
            ex: ex || "HKEX",
            hay: (sym + " " + code5 + " " + code4 + " " + zh + " " + toSimp(zh) + " " + en + " " + al.join(" ")).toLowerCase()
          };
          hkList.push(hItem);
          hkBySym[sym] = hItem;
        }
      });
      store.usList = usList;
      store.usBySym = usBySym;
      store.cnList = cnList;
      store.cnBySym = cnBySym;
      store.hkList = hkList;
      store.hkBySym = hkBySym;
      store.universeLoaded = true;
      store.universeLoading = null;
    }).catch(function (err) {
      store.universeLoading = null;
      throw err;
    });
    return store.universeLoading;
  }

  function ensureData() {
    if (store.loaded) return Promise.resolve();
    if (store.loading) return store.loading;
    loadSubsCache();
    loadUsExtCache();
    store.error = null;
    store.loading = Promise.all([
      fetchJson("data/us_screener.json"),
      ensureUniverse()
    ]).then(function (res) {
      var sc = res[0] || {};
      var usBySym = store.usBySym;

      store.meta = {
        updatedAt: sc.updatedAt || "",
        universeUpdatedAt: store.universeUpdatedAt || "",
        source: sc.source || "SEC EDGAR 官方 XBRL Frames API",
        sourceUrl: sc.sourceUrl || "https://www.sec.gov/edgar/sec-api-documentation",
        periods: sc.periods || [],
        universeUsCount: sc.universeUsCount || store.usList.length || 0,
        coveredCount: sc.coveredCount || 0,
        ocfPositiveCount: sc.ocfPositiveCount || 0,
        ocfNegativeCount: sc.ocfNegativeCount || 0,
        fcfPositiveCount: sc.fcfPositiveCount || 0,
        fcfNegativeCount: sc.fcfNegativeCount || 0
      };
      store.cikMap = store.cikMap || {};

      // 解析 SEC XBRL 财务索引
      var finRows = [];
      var finBySym = {};
      (sc.rows || []).forEach(function (r) {
        if (!r || !r[0]) return;
        var sym = String(r[0]).toUpperCase();
        var obj = {
          sym: sym,
          cik: r[1] || "",
          ex: r[2] || (usBySym[sym] ? usBySym[sym].ex : ""),
          period: r[3] || "",
          end: r[4] || "",
          ocf: isNum(r[5]) ? r[5] : null,
          capex: isNum(r[6]) ? r[6] : null,
          fcf: isNum(r[7]) ? r[7] : null,
          rev: isNum(r[8]) ? r[8] : null,
          revPrev: isNum(r[9]) ? r[9] : null,
          revYoY: isNum(r[10]) ? r[10] : null,
          ni: isNum(r[11]) ? r[11] : null,
          gp: isNum(r[12]) ? r[12] : null,
          gm: isNum(r[13]) ? r[13] : null,
          nm: isNum(r[14]) ? r[14] : null,
          cash: isNum(r[15]) ? r[15] : null,
          assets: isNum(r[16]) ? r[16] : null,
          liab: isNum(r[17]) ? r[17] : null,
          eq: isNum(r[18]) ? r[18] : null,
          dta: isNum(r[19]) ? r[19] : null,
          rd: isNum(r[20]) ? r[20] : null,
          accn: r[21] || "",
          loc: r[22] || "",
          bsEnd: r[23] || "",
          cur: "USD",
          sourceType: "SEC EDGAR XBRL Frames"
        };
        finRows.push(obj);
        finBySym[sym] = obj;
      });
      store.finRows = finRows;
      store.finBySym = finBySym;
      // 按与 filteredRows() 一致的 CIK 去重口径统计各筛选按钮数量，避免与下方「符合条件 N 家」口径不一致
      var seenCik = {};
      var dc = { covered: 0, ocfPos: 0, ocfNeg: 0, fcfPos: 0, fcfNeg: 0 };
      finRows.forEach(function (r) {
        var k = r.cik || ("SYM:" + r.sym);
        if (seenCik[k]) return;
        seenCik[k] = true;
        dc.covered++;
        if (isNum(r.ocf)) {
          if (r.ocf > 0) dc.ocfPos++;
          else if (r.ocf < 0) dc.ocfNeg++;
        }
        if (isNum(r.fcf)) {
          if (r.fcf > 0) dc.fcfPos++;
          else if (r.fcf < 0) dc.fcfNeg++;
        }
      });
      store.dedupCounts = dc;
      store.loaded = true;
      store.loading = false;

      // 对当前美股看板上的卡片触发按需 SEC Submissions 补全（SIC 主营业务与 10-K 原文链接）
      loadCardsFor("US").forEach(enrichCard);
      redraw();
    }).catch(function (err) {
      store.loading = false;
      store.error = err ? err.message : "加载失败";
      redraw();
    });
    return store.loading;
  }

  function ensureCnData() {
    if (store.cnLoaded) return Promise.resolve();
    if (store.cnLoading) return store.cnLoading;
    loadCnExtCache();
    store.cnError = null;
    store.cnLoading = Promise.all([
      fetchJson("data/cn_screener.json"),
      ensureUniverse()
    ]).then(function (res) {
      var sc = res[0] || {};
      var cnBySym = store.cnBySym;

      store.cnMeta = {
        updatedAt: sc.updatedAt || "",
        universeUpdatedAt: store.universeUpdatedAt || "",
        source: sc.source || "东方财富数据中心全市场 A 股年报三表",
        sourceUrl: sc.sourceUrl || "https://data.eastmoney.com/bbsj/",
        periods: sc.periods || [],
        universeCnCount: sc.universeCnCount || store.cnList.length || 0,
        coveredCount: sc.coveredCount || 0,
        ocfPositiveCount: sc.ocfPositiveCount || 0,
        ocfNegativeCount: sc.ocfNegativeCount || 0,
        fcfPositiveCount: sc.fcfPositiveCount || 0,
        fcfNegativeCount: sc.fcfNegativeCount || 0
      };

      var finRows = [];
      var finBySym = {};
      var cc = { covered: 0, ocfPos: 0, ocfNeg: 0, fcfPos: 0, fcfNeg: 0 };
      (sc.rows || []).forEach(function (r) {
        if (!r || !r[0]) return;
        var sym = String(r[0]).toUpperCase();
        var obj = {
          sym: sym,
          code: r[1] || cnCodeOf(sym),
          ex: r[2] || (cnBySym[sym] ? cnBySym[sym].ex : ""),
          period: r[3] || "",
          end: r[4] || "",
          ocf: isNum(r[5]) ? r[5] : null,
          capex: isNum(r[6]) ? r[6] : null,
          fcf: isNum(r[7]) ? r[7] : null,
          rev: isNum(r[8]) ? r[8] : null,
          revPrev: isNum(r[9]) ? r[9] : null,
          revYoY: isNum(r[10]) ? r[10] : null,
          ni: isNum(r[11]) ? r[11] : null,
          deductNi: isNum(r[12]) ? r[12] : null,
          gp: isNum(r[13]) ? r[13] : null,
          gm: isNum(r[14]) ? r[14] : null,
          nm: isNum(r[15]) ? r[15] : null,
          cash: isNum(r[16]) ? r[16] : null,
          assets: isNum(r[17]) ? r[17] : null,
          liab: isNum(r[18]) ? r[18] : null,
          eq: isNum(r[19]) ? r[19] : null,
          dta: isNum(r[20]) ? r[20] : null,
          ind: r[21] || "",
          noticeDate: r[22] || "",
          bsEnd: r[23] || "",
          cur: "CNY",
          sourceType: "A 股经审计年报三表"
        };
        finRows.push(obj);
        finBySym[sym] = obj;
        cc.covered++;
        if (isNum(obj.ocf)) {
          if (obj.ocf > 0) cc.ocfPos++;
          else if (obj.ocf < 0) cc.ocfNeg++;
        }
        if (isNum(obj.fcf)) {
          if (obj.fcf > 0) cc.fcfPos++;
          else if (obj.fcf < 0) cc.fcfNeg++;
        }
      });
      store.cnFinRows = finRows;
      store.cnFinBySym = finBySym;
      store.cnCounts = cc;
      store.cnLoaded = true;
      store.cnLoading = false;
      loadCardsFor("CN").forEach(enrichCnCard);
      redraw();
    }).catch(function (err) {
      store.cnLoading = false;
      store.cnError = err ? err.message : "加载失败";
      redraw();
    });
    return store.cnLoading;
  }

  function ensureHkData() {
    if (store.hkLoaded) return Promise.resolve();
    if (store.hkLoading) return store.hkLoading;
    loadHkExtCache();
    store.hkError = null;
    store.hkLoading = Promise.all([
      fetchJson("data/hk_screener.json"),
      ensureUniverse()
    ]).then(function (res) {
      var sc = res[0] || {};
      var hkBySym = store.hkBySym;

      store.hkMeta = {
        updatedAt: sc.updatedAt || "",
        universeUpdatedAt: store.universeUpdatedAt || "",
        source: sc.source || "东方财富港股 F10 年报主要财务指标与现金流量表",
        sourceUrl: sc.sourceUrl || "https://emweb.securities.eastmoney.com/PC_HKF10/FinancialAnalysis/index",
        periods: sc.periods || [],
        universeHkCount: sc.universeHkCount || store.hkList.length || 0,
        coveredCount: sc.coveredCount || 0,
        ocfPositiveCount: sc.ocfPositiveCount || 0,
        ocfNegativeCount: sc.ocfNegativeCount || 0,
        fcfPositiveCount: sc.fcfPositiveCount || 0,
        fcfNegativeCount: sc.fcfNegativeCount || 0
      };

      var finRows = [];
      var finBySym = {};
      var hc = { covered: 0, ocfPos: 0, ocfNeg: 0, fcfPos: 0, fcfNeg: 0 };
      (sc.rows || []).forEach(function (r) {
        if (!r || !r[0]) return;
        var sym = String(r[0]).toUpperCase();
        var obj = {
          sym: sym,
          code: r[1] || hkCode5Of(sym),
          ex: r[2] || (hkBySym[sym] ? hkBySym[sym].ex : "HKEX"),
          period: r[3] || "",
          end: r[4] || "",
          ocf: isNum(r[5]) ? r[5] : null,
          capex: isNum(r[6]) ? r[6] : null,
          fcf: isNum(r[7]) ? r[7] : null,
          rev: isNum(r[8]) ? r[8] : null,
          revPrev: isNum(r[9]) ? r[9] : null,
          revYoY: isNum(r[10]) ? r[10] : null,
          ni: isNum(r[11]) ? r[11] : null,
          gm: isNum(r[12]) ? r[12] : null,
          nm: isNum(r[13]) ? r[13] : null,
          roe: isNum(r[14]) ? r[14] : null,
          cash: isNum(r[15]) ? r[15] : null,
          assets: isNum(r[16]) ? r[16] : null,
          liab: isNum(r[17]) ? r[17] : null,
          eq: isNum(r[18]) ? r[18] : null,
          dta: isNum(r[19]) ? r[19] : null,
          ind: r[20] || "",
          dpsHkd: isNum(r[21]) ? r[21] : null,
          divRate: isNum(r[22]) ? r[22] : null,
          orgType: r[23] || "",
          capexPartial: !!r[24],
          cur: "CNY",
          sourceType: "港股经审计年报（CNY 折算）"
        };
        finRows.push(obj);
        finBySym[sym] = obj;
        hc.covered++;
        if (isNum(obj.ocf)) {
          if (obj.ocf > 0) hc.ocfPos++;
          else if (obj.ocf < 0) hc.ocfNeg++;
        }
        if (isNum(obj.fcf)) {
          if (obj.fcf > 0) hc.fcfPos++;
          else if (obj.fcf < 0) hc.fcfNeg++;
        }
      });
      store.hkFinRows = finRows;
      store.hkFinBySym = finBySym;
      store.hkCounts = hc;
      store.hkLoaded = true;
      store.hkLoading = false;
      loadCardsFor("HK").forEach(enrichHkCard);
      redraw();
    }).catch(function (err) {
      store.hkLoading = false;
      store.hkError = err ? err.message : "加载失败";
      redraw();
    });
    return store.hkLoading;
  }

  function patchCardEl(sym) {
    if (!ui.host || !isScreenerActive()) return false;
    var btn = null;
    var btns = ui.host.querySelectorAll(".sc-card [data-sc-toggle]");
    for (var i = 0; i < btns.length; i++) {
      if (btns[i].getAttribute("data-sc-toggle") === sym) { btn = btns[i]; break; }
    }
    var cardEl = btn && btn.closest(".sc-card");
    if (!cardEl || !cardEl.parentNode) return false;
    var tmp = document.createElement("div");
    tmp.innerHTML = renderCard(sym);
    if (!tmp.firstElementChild) return false;
    cardEl.parentNode.replaceChild(tmp.firstElementChild, cardEl);
    return true;
  }

  function patchCardsByCik(cik) {
    if (!ui.host || !isScreenerActive() || isCnMarket() || isHkMarket()) return;
    var cards = loadCardsFor("US");
    cards.forEach(function (sym) {
      if (lookupCik(sym) === cik) patchCardEl(sym);
    });
  }

  // 按需加载本地 SEC XBRL 分片（仅当用户添加了 us_screener.json 未收录的美股时）
  function ensureShardFor(sym) {
    if (isCnSym(sym) || isHkSym(sym) || store.finBySym[sym] || store.shardData[sym]) return;
    var ch = sym.charAt(0).toUpperCase();
    var key = /^[A-Z]$/.test(ch) ? ch : "other";
    if (!store.shardLoaded[key]) {
      store.shardLoaded[key] = fetchJson("data/sec_xbrl_shards/" + key + ".json").then(function (d) {
        var tickers = (d && d.tickers) || {};
        var ciks = (d && d.ciks) || {};
        Object.keys(tickers).forEach(function (t) {
          var c = tickers[t];
          var comp = ciks[c];
          if (!comp || !Array.isArray(comp.a) || !comp.a.length) return;
          var ann = comp.a.slice().sort(function (a, b) { return String(b[0] || "").localeCompare(String(a[0] || "")); });
          var latest = ann[0];
          var prev = ann[1] || null;
          var rev = isNum(latest[2]) ? latest[2] : null;
          var ni = isNum(latest[3]) ? latest[3] : null;
          var ocf = isNum(latest[5]) ? latest[5] : null;
          var cash = isNum(latest[6]) ? latest[6] : null;
          var revPrev = prev && isNum(prev[2]) ? prev[2] : null;
          var revYoY = (rev !== null && revPrev !== null && revPrev > 0) ? Math.round((rev - revPrev) / revPrev * 1000) / 10 : null;
          var nm = (ni !== null && rev !== null && rev > 0) ? Math.round(ni / rev * 1000) / 10 : null;
          var endD = String(latest[0] || "");
          store.shardData[t.toUpperCase()] = {
            sym: t.toUpperCase(),
            cik: c,
            ex: store.usBySym[t.toUpperCase()] ? store.usBySym[t.toUpperCase()].ex : "",
            period: endD.length >= 4 ? "FY" + endD.slice(0, 4) : "FY",
            end: endD,
            cur: comp.cur || "USD",
            ocf: ocf, capex: null, fcf: null,
            rev: rev, revPrev: revPrev, revYoY: revYoY,
            ni: ni, gp: null, gm: null, nm: nm,
            cash: cash, assets: null, liab: null, eq: null, dta: null,
            rd: null, accn: "", loc: "", bsEnd: cash !== null ? endD : "",
            sourceType: "SEC EDGAR Company Facts"
          };
        });
        loadCardsFor("US").forEach(function (cardSym) {
          if (store.shardData[cardSym]) patchCardEl(cardSym);
        });
      }).catch(function () {
        delete store.shardLoaded[key];
      });
    }
  }

  var cikMapPromise = null;
  function ensureCikMap() {
    if (store.cikMapLoaded) return Promise.resolve();
    if (cikMapPromise) return cikMapPromise;
    cikMapPromise = fetchJson("data/sec_cik.json").then(function (d) {
      store.cikMap = (d && d.map) || {};
      store.cikMapLoaded = true;
    }).catch(function () {
      cikMapPromise = null;
    });
    return cikMapPromise;
  }

  // 按需直连 SEC EDGAR Submissions API 获取官方 SIC 行业/主营业务分类与最新 10-K/20-F 原文链接
  var subQueue = [];
  var subActive = 0;
  function drainSubQueue() {
    while (subActive < 4 && subQueue.length) {
      var cik = subQueue.shift();
      fetchSubmission(cik);
    }
  }

  function fetchSubmission(cik) {
    if (!cik) return;
    if (store.subs[cik] && (store.subs[cik].status === "ok" || store.subs[cik].status === "loading")) return;
    store.subs[cik] = { status: "loading" };
    subActive++;
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = null;
    var timeoutP = new Promise(function (_, rej) {
      timer = setTimeout(function () { if (ctrl) ctrl.abort(); rej(new Error("请求超时")); }, 10000);
    });
    var reqOpts = { headers: { Accept: "application/json" } };
    if (ctrl) reqOpts.signal = ctrl.signal;
    Promise.race([
      fetch("https://data.sec.gov/submissions/CIK" + encodeURIComponent(cik) + ".json", reqOpts).then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      }),
      timeoutP
    ]).then(function (d) {
      clearTimeout(timer);
      var rec = (d && d.filings && d.filings.recent) || {};
      var forms = rec.form || [];
      var accns = rec.accessionNumber || [];
      var docs = rec.primaryDocument || [];
      var dates = rec.filingDate || [];
      var form10k = "", date10k = "", url10k = "";
      var primaryIdx = -1, amendIdx = -1;
      for (var i = 0; i < forms.length; i++) {
        var fm = String(forms[i] || "").toUpperCase();
        if (primaryIdx < 0 && (fm === "10-K" || fm === "20-F" || fm === "40-F")) {
          primaryIdx = i;
          break;
        }
        if (amendIdx < 0 && (fm === "10-K/A" || fm === "20-F/A" || fm === "40-F/A")) {
          amendIdx = i;
        }
      }
      var pickIdx = primaryIdx >= 0 ? primaryIdx : amendIdx;
      if (pickIdx >= 0) {
        form10k = String(forms[pickIdx] || "").toUpperCase();
        date10k = dates[pickIdx] || "";
        var accClean = String(accns[pickIdx] || "").replace(/-/g, "");
        var cikInt = parseInt(cik, 10);
        var docName = String(docs[pickIdx] || "").split("/").pop();
        if (accClean && docName && isFinite(cikInt) && cikInt > 0) {
          url10k = "https://www.sec.gov/Archives/edgar/data/" + cikInt + "/" + encodeURIComponent(accClean) + "/" + encodeURIComponent(docName);
        }
      }
      store.subs[cik] = {
        status: "ok",
        sic: d.sic ? String(d.sic) : "",
        sicDesc: d.sicDescription ? String(d.sicDescription) : "",
        entityName: d.name ? String(d.name) : "",
        state: d.stateOfIncorporation ? String(d.stateOfIncorporation) : "",
        form10k: form10k,
        filingDate10k: date10k,
        url10k: url10k
      };
      saveSubsCache();
    }).catch(function () {
      clearTimeout(timer);
      store.subs[cik] = { status: "err" };
    }).then(function () {
      subActive = Math.max(0, subActive - 1);
      drainSubQueue();
      patchCardsByCik(cik);
    });
  }

  function queueSubFor(cik) {
    if (cik && (!store.subs[cik] || store.subs[cik].status === "err")) {
      if (subQueue.indexOf(cik) < 0) subQueue.push(cik);
      drainSubQueue();
    }
  }

  function enrichCard(sym) {
    var s = String(sym || "").toUpperCase();
    if (isCnSym(s)) {
      enrichCnCard(s);
      return;
    }
    if (isHkSym(s)) {
      enrichHkCard(s);
      return;
    }
    if (!store.finBySym[s]) ensureShardFor(s);
    enrichUsCard(s);
    var cik = lookupCik(s);
    if (cik) {
      queueSubFor(cik);
    } else if (!store.cikMapLoaded) {
      ensureCikMap().then(function () {
        var c2 = lookupCik(s);
        if (c2) {
          patchCardEl(s);
          queueSubFor(c2);
        }
      });
    }
  }

  // ---------------------------------------------------------------- A-share live enrichment (CORS direct)
  function fetchWithTimeoutJson(url, ms) {
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = null;
    var timeoutP = new Promise(function (_, rej) {
      timer = setTimeout(function () {
        if (ctrl) ctrl.abort();
        rej(new Error("请求超时"));
      }, ms || 10000);
    });
    var opts = { cache: "no-store" };
    if (ctrl) opts.signal = ctrl.signal;
    return Promise.race([
      fetch(url, opts).then(function (r) {
        if (!r || !r.ok) throw new Error("HTTP " + (r ? r.status : 0));
        return r.json();
      }),
      timeoutP
    ]).then(
      function (d) { clearTimeout(timer); return d; },
      function (e) { clearTimeout(timer); throw e; }
    );
  }

  function fetchEmDc(reportName, filter, columns, sortColumns, sortTypes, pageSize) {
    var qs = "reportName=" + encodeURIComponent(reportName) +
      "&columns=" + encodeURIComponent(columns) +
      "&pageSize=" + encodeURIComponent(String(pageSize || 10)) +
      "&pageNumber=1" +
      "&filter=" + encodeURIComponent(filter);
    if (sortColumns) qs += "&sortColumns=" + encodeURIComponent(sortColumns);
    if (sortTypes) qs += "&sortTypes=" + encodeURIComponent(sortTypes);
    return fetchWithTimeoutJson(EM_DC_API + "?" + qs, 10000).then(function (doc) {
      if (!doc || !doc.success || !doc.result || !Array.isArray(doc.result.data)) return [];
      return doc.result.data;
    });
  }

  function cnTencentKey(sym, ex) {
    var s = String(sym || "").toUpperCase();
    var code = cnCodeOf(s);
    if (!code) return "";
    if (/\.SS$/.test(s)) return "sh" + code;
    if (/\.SZ$/.test(s)) return "sz" + code;
    if (/\.BJ$/.test(s)) return "bj" + code;
    var e = String(ex || "").toUpperCase();
    var pfx = (e === "SSE" || /^6/.test(code)) ? "sh" : ((e === "BSE" || /^[489]/.test(code)) ? "bj" : "sz");
    return pfx + code;
  }

  function parseTencentKline(doc) {
    var data = doc && doc.data && typeof doc.data === "object" ? doc.data[Object.keys(doc.data)[0]] : null;
    if (!data) return [];
    var arr = data.qfqday || data.day;
    if (!Array.isArray(arr)) return [];
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      var b = arr[i];
      if (!Array.isArray(b) || b.length < 5) continue;
      var o = parseFloat(b[1]), c = parseFloat(b[2]), h = parseFloat(b[3]), l = parseFloat(b[4]), v = parseFloat(b[5]);
      if (!isFinite(c) || c <= 0) continue;
      if (!isFinite(o) || o <= 0) o = c;
      if (!isFinite(h) || h <= 0) h = Math.max(o, c);
      if (!isFinite(l) || l <= 0) l = Math.min(o, c);
      out.push({
        d: String(b[0] || "").slice(0, 10),
        o: o,
        h: Math.max(h, o, c),
        l: Math.min(l, o, c),
        c: c,
        v: isFinite(v) && v >= 0 ? v : 0
      });
    }
    return out;
  }

  function loadSharedKline(market, sym, ex, fallbackFn) {
    if (window.StockKline && typeof window.StockKline.load === "function") {
      var cur = market === "CN" ? "CNY" : market === "HK" ? "HKD" : "USD";
      var src = { market: market, symbol: sym, ex: ex || "", currency: cur, name: sym };
      return window.StockKline.load(src, "day").then(function (r) {
        if (r && Array.isArray(r.bars) && r.bars.length >= 2) return r.bars;
        return fallbackFn();
      }).catch(fallbackFn);
    }
    return fallbackFn();
  }

  function fetchCnKline(sym, ex) {
    var key = cnTencentKey(sym, ex);
    if (!key) return Promise.resolve([]);
    return loadSharedKline("CN", sym, ex, function () {
      var u1 = "https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get?param=" + encodeURIComponent(key) + ",day,,,260,qfq";
      var u2 = "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=" + encodeURIComponent(key) + ",day,,,260,qfq";
      return fetchWithTimeoutJson(u1, 10000).then(function (doc) {
        var bars = parseTencentKline(doc);
        if (bars.length >= 2) return bars;
        return fetchWithTimeoutJson(u2, 10000).then(parseTencentKline);
      }).catch(function () {
        return fetchWithTimeoutJson(u2, 10000).then(parseTencentKline);
      });
    });
  }

  function cleanIsoDate(v) {
    var s = String(v || "").trim();
    return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : "";
  }

  function toFinNum(v) {
    if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }

  function parseMainBiz(orgRows, mainopRows) {
    var mainBiz = "";
    if (Array.isArray(orgRows) && orgRows.length && orgRows[0] && orgRows[0].MAIN_BUSINESS) {
      mainBiz = String(orgRows[0].MAIN_BUSINESS).trim().replace(/\s+/g, " ");
    }
    var bizDate = "";
    var bizItems = [];
    if (Array.isArray(mainopRows) && mainopRows.length) {
      // 取最新报告期（优先产品分类 MAINOP_TYPE=2，否则任意可用分类）
      var byType = { "2": [], "1": [] };
      mainopRows.forEach(function (r) {
        if (!r || !r.ITEM_NAME) return;
        var tp = String(r.MAINOP_TYPE || "2");
        if (tp === "2" || tp === "1") byType[tp].push(r);
      });
      var pool = byType["2"].length ? byType["2"] : byType["1"];
      if (pool.length) {
        var latestDate = "";
        pool.forEach(function (r) {
          var dt = cleanIsoDate(r.REPORT_DATE);
          if (dt && dt > latestDate) latestDate = dt;
        });
        bizDate = latestDate;
        var seen = {};
        pool.forEach(function (r) {
          if (cleanIsoDate(r.REPORT_DATE) !== latestDate) return;
          var name = String(r.ITEM_NAME || "").trim();
          if (!name || /^其中[:：]/.test(name) || seen[name]) return;
          var ratio = toFinNum(r.MBI_RATIO);
          if (ratio === null || ratio <= 0) return;
          seen[name] = true;
          var pct = ratio <= 1.05 ? ratio * 100 : ratio;
          bizItems.push({ name: name, ratio: Math.round(pct * 10) / 10 });
        });
        bizItems.sort(function (a, b) { return b.ratio - a.ratio; });
        bizItems = bizItems.slice(0, 3);
      }
    }
    return { mainBiz: mainBiz, bizDate: bizDate, bizItems: bizItems };
  }

  function parseLatestMargin(finRows) {
    if (!Array.isArray(finRows) || !finRows.length) {
      return { latestPeriod: "", latestDate: "", latestGm: null, latestNm: null, latestPnm: null };
    }
    var r = finRows[0] || {};
    var dt = cleanIsoDate(r.REPORT_DATE);
    var yr = dt ? dt.slice(0, 4) : "";
    var rtype = String(r.REPORT_TYPE || "").trim();
    var period = yr && rtype ? (yr + rtype) : (dt || rtype);
    var gm = toFinNum(r.XSMLL);
    var nm = toFinNum(r.XSJLL);
    var rev = toFinNum(r.TOTALOPERATEREVE);
    var pnp = toFinNum(r.PARENTNETPROFIT);
    var pnm = (rev !== null && rev > 0 && pnp !== null) ? Math.round((pnp / rev) * 1000) / 10 : null;
    return {
      latestPeriod: period,
      latestDate: dt,
      latestGm: gm !== null && gm >= -200 && gm <= 100 ? Math.round(gm * 10) / 10 : null,
      latestNm: nm !== null && nm >= -500 && nm <= 500 ? Math.round(nm * 10) / 10 : null,
      latestPnm: pnm
    };
  }

  function shortDivProfile(raw) {
    var s = String(raw || "").trim();
    if (!s) return "";
    // 去掉 “(含税,扣税后...)” 这类冗长括注，保留核心方案
    var idx = s.indexOf("(");
    var idx2 = s.indexOf("（");
    var cut = idx >= 0 && idx2 >= 0 ? Math.min(idx, idx2) : (idx >= 0 ? idx : idx2);
    var core = cut > 0 ? s.slice(0, cut).trim() : s;
    return core.replace(/(\d+)\.00元/g, "$1元");
  }

  function parseDividends(divRows) {
    if (!Array.isArray(divRows) || !divRows.length) {
      return { latestDiv: null, divHistory: [], ttmDivPerShare: null, ttmHasBonusShare: false };
    }
    var byRd = {};
    var valid = [];
    divRows.forEach(function (r) {
      if (!r) return;
      var prog = String(r.ASSIGN_PROGRESS || "").trim();
      if (/停止|不分配|取消/.test(prog)) return;
      var pretax10 = toFinNum(r.PRETAX_BONUS_RMB);
      if (pretax10 === null || pretax10 <= 0) return;
      var rd = cleanIsoDate(r.REPORT_DATE);
      var key = rd || cleanIsoDate(r.EX_DIVIDEND_DATE) || String(r.IMPL_PLAN_PROFILE || "");
      if (byRd[key]) return;
      byRd[key] = true;
      var fullProfile = String(r.IMPL_PLAN_PROFILE || ("10派" + pretax10 + "元")).trim();
      valid.push({
        reportDate: rd,
        exDate: cleanIsoDate(r.EX_DIVIDEND_DATE),
        noticeDate: cleanIsoDate(r.PLAN_NOTICE_DATE),
        progress: prog,
        pretax10: pretax10,
        profile: shortDivProfile(fullProfile),
        fullProfile: fullProfile
      });
    });
    if (!valid.length) {
      return { latestDiv: null, divHistory: [], ttmDivPerShare: null, ttmHasBonusShare: false };
    }
    var nowMs = Date.now();
    var oneYearMs = 366 * 86400000;
    var ttmSum = 0;
    var ttmCount = 0;
    var ttmHasBonusShare = false;
    valid.forEach(function (item) {
      if (!item.exDate) return;
      var exMs = Date.parse(item.exDate + "T00:00:00Z");
      if (!isFinite(exMs)) return;
      var diff = nowMs - exMs;
      if (diff >= 0 && diff <= oneYearMs) {
        if (/[送转]/.test(item.fullProfile)) ttmHasBonusShare = true;
        ttmSum += item.pretax10 / 10;
        ttmCount++;
      }
    });
    return {
      latestDiv: valid[0],
      divHistory: valid.slice(0, 3),
      ttmDivPerShare: ttmCount > 0 ? Math.round(ttmSum * 10000) / 10000 : null,
      ttmHasBonusShare: ttmHasBonusShare
    };
  }

  function parseTop5Holders(rows, ratioKey) {
    if (!Array.isArray(rows) || !rows.length) {
      return { endDate: "", top5Sum: null, items: [] };
    }
    // 按 END_DATE 分组，优先选取包含 >=5 名股东的最新完整报告期，避免临时变动公告与季报混期重复累加
    var groups = {};
    var dates = [];
    rows.forEach(function (r) {
      if (!r) return;
      var dt = cleanIsoDate(r.END_DATE);
      if (!dt) return;
      if (!groups[dt]) {
        groups[dt] = [];
        dates.push(dt);
      }
      groups[dt].push(r);
    });
    dates.sort(function (a, b) { return b.localeCompare(a); });
    if (!dates.length) return { endDate: "", top5Sum: null, items: [] };
    var chosenDate = dates[0];
    for (var i = 0; i < dates.length; i++) {
      if (groups[dates[i]].length >= 5) {
        chosenDate = dates[i];
        break;
      }
    }
    var list = groups[chosenDate].slice().sort(function (a, b) {
      return (toFinNum(a.HOLDER_RANK) || 99) - (toFinNum(b.HOLDER_RANK) || 99);
    });
    var seenRank = {};
    var items = [];
    var sum = 0;
    for (var j = 0; j < list.length && items.length < 5; j++) {
      var row = list[j];
      var rank = toFinNum(row.HOLDER_RANK) || (items.length + 1);
      var name = String(row.HOLDER_NAME || "").trim();
      var ratio = toFinNum(row[ratioKey]);
      if (!name || ratio === null || seenRank[rank]) continue;
      seenRank[rank] = true;
      var r2 = Math.round(ratio * 100) / 100;
      items.push({ rank: rank, name: name, ratio: r2 });
      sum += ratio;
    }
    return {
      endDate: chosenDate,
      top5Sum: items.length ? Math.round(sum * 100) / 100 : null,
      items: items
    };
  }

  var cnExtQueue = [];
  var cnExtActive = 0;

  function drainCnExtQueue() {
    while (cnExtActive < 3 && cnExtQueue.length) {
      var sym = cnExtQueue.shift();
      fetchCnExt(sym);
    }
  }

  function fetchCnExt(sym) {
    var code = cnCodeOf(sym);
    if (!code) return;
    var existing = store.cnExt[sym];
    if (existing && (existing.status === "loading" || (existing.status === "ok" && isNum(existing.ts) && (Date.now() - existing.ts) < CN_EXT_TTL))) {
      return;
    }
    var item = store.cnBySym[sym];
    var fin = store.cnFinBySym[sym];
    var ex = (fin && fin.ex) || (item && item.ex) || "";
    store.cnExt[sym] = { status: "loading", klineStatus: "loading", kline: [] };
    cnExtActive++;

    var filt = '(SECURITY_CODE="' + code + '")';
    var pOrg = fetchEmDc("RPT_F10_BASIC_ORGINFO", filt, "SECURITY_CODE,MAIN_BUSINESS", "", "", 1).catch(function () { return null; });
    var pMainop = fetchEmDc("RPT_F10_FN_MAINOP", filt, "REPORT_DATE,MAINOP_TYPE,ITEM_NAME,MBI_RATIO", "REPORT_DATE,MBI_RATIO", "-1,-1", 20).catch(function () { return null; });
    var pFin = fetchEmDc("RPT_F10_FINANCE_MAINFINADATA", filt, "REPORT_DATE,REPORT_TYPE,XSMLL,XSJLL,PARENTNETPROFIT,TOTALOPERATEREVE", "REPORT_DATE", "-1", 2).catch(function () { return null; });
    var pDiv = fetchEmDc("RPT_SHAREBONUS_DET", filt, "REPORT_DATE,IMPL_PLAN_PROFILE,PRETAX_BONUS_RMB,EX_DIVIDEND_DATE,ASSIGN_PROGRESS,PLAN_NOTICE_DATE", "REPORT_DATE,PLAN_NOTICE_DATE", "-1,-1", 10).catch(function () { return null; });
    var pHold = fetchEmDc("RPT_F10_EH_HOLDERS", filt, "END_DATE,HOLDER_RANK,HOLDER_NAME,HOLD_NUM_RATIO", "END_DATE,HOLDER_RANK", "-1,1", 20).catch(function () { return null; });
    var pFree = fetchEmDc("RPT_F10_EH_FREEHOLDERS", filt, "END_DATE,HOLDER_RANK,HOLDER_NAME,FREE_HOLDNUM_RATIO", "END_DATE,HOLDER_RANK", "-1,1", 20).catch(function () { return null; });
    var pKline = fetchCnKline(sym, ex).catch(function () { return null; });

    Promise.all([pOrg, pMainop, pFin, pDiv, pHold, pFree, pKline]).then(function (res) {
      var orgRows = res[0], mainopRows = res[1], finRows = res[2], divRows = res[3], holdRows = res[4], freeRows = res[5], klineBars = res[6];
      var anyOk = !!(orgRows || mainopRows || finRows || divRows || holdRows || freeRows || (klineBars && klineBars.length));
      if (!anyOk) {
        store.cnExt[sym] = { status: "err", klineStatus: "err", kline: [] };
        return;
      }
      var biz = parseMainBiz(orgRows, mainopRows);
      var margin = parseLatestMargin(finRows);
      var div = parseDividends(divRows);
      var holders = parseTop5Holders(holdRows, "HOLD_NUM_RATIO");
      var freeHolders = parseTop5Holders(freeRows, "FREE_HOLDNUM_RATIO");
      store.cnExt[sym] = {
        status: "ok",
        ts: Date.now(),
        mainBiz: biz.mainBiz,
        bizDate: biz.bizDate,
        bizItems: biz.bizItems,
        latestPeriod: margin.latestPeriod,
        latestDate: margin.latestDate,
        latestGm: margin.latestGm,
        latestNm: margin.latestNm,
        latestPnm: margin.latestPnm,
        latestDiv: div.latestDiv,
        divHistory: div.divHistory,
        ttmDivPerShare: div.ttmDivPerShare,
        ttmHasBonusShare: div.ttmHasBonusShare,
        holders: holders,
        freeHolders: freeHolders,
        klineStatus: klineBars && klineBars.length >= 2 ? "ok" : "err",
        lastClose: klineBars && klineBars.length ? klineBars[klineBars.length - 1].c : null,
        kline: klineBars || []
      };
      saveCnExtCache();
    }).catch(function () {
      store.cnExt[sym] = { status: "err", klineStatus: "err", kline: [] };
    }).then(function () {
      cnExtActive = Math.max(0, cnExtActive - 1);
      drainCnExtQueue();
      if (isCnMarket()) patchCardEl(sym);
    });
  }

  function enrichCnCard(sym) {
    var s = String(sym || "").toUpperCase();
    if (!isCnSym(s)) return;
    var cur = store.cnExt[s];
    if (cur && (cur.status === "loading" || (cur.status === "ok" && isNum(cur.ts) && (Date.now() - cur.ts) < CN_EXT_TTL))) {
      return;
    }
    if (cnExtQueue.indexOf(s) < 0) cnExtQueue.push(s);
    drainCnExtQueue();
  }

  // ---------------------------------------------------------------- US-share live enrichment (CORS direct)
  function fetchUsSuffixFromQuote(sym) {
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = null;
    var timeoutP = new Promise(function (_, rej) {
      timer = setTimeout(function () { if (ctrl) ctrl.abort(); rej(new Error("请求超时")); }, 6000);
    });
    var opts = { cache: "no-store" };
    if (ctrl) opts.signal = ctrl.signal;
    return Promise.race([
      fetch("https://qt.gtimg.cn/q=us" + encodeURIComponent(sym), opts).then(function (r) {
        if (!r || !r.ok) return null;
        return typeof r.text === "function" ? r.text() : null;
      }),
      timeoutP
    ]).then(function (txt) {
      clearTimeout(timer);
      if (typeof txt !== "string") return null;
      var m = /="([^"]*)"/.exec(txt);
      if (!m) return null;
      var f = m[1].split("~");
      return f[2] && /\./.test(f[2]) ? f[2] : null;
    }).catch(function () {
      clearTimeout(timer);
      return null;
    });
  }

  function fetchUsKline(sym, ex) {
    var s = String(sym || "").toUpperCase();
    if (!s) return Promise.resolve([]);
    return loadSharedKline("US", s, ex, function () {
      var guess = s.replace(/-/g, ".") + (ex === "NYSE" ? ".N" : ex === "AMEX" ? ".AM" : ".OQ");
      function pull(suf) {
        var u = "https://web.ifzq.gtimg.cn/appstock/app/usfqkline/get?param=us" + encodeURIComponent(suf) + ",day,,,260,qfq";
        return fetchWithTimeoutJson(u, 10000).then(function (doc) {
          var bars = parseTencentKline(doc);
          if (bars.length < 2) throw new Error("无美股 K 线");
          return bars;
        });
      }
      return fetchUsSuffixFromQuote(s).then(function (suf) {
        var firstSuf = suf || guess;
        return pull(firstSuf).catch(function () {
          if (suf && suf !== guess) return pull(guess);
          var alt = s.replace(/-/g, ".") + (firstSuf.slice(-2) === ".N" ? ".OQ" : ".N");
          if (alt !== firstSuf) return pull(alt);
          return [];
        });
      });
    });
  }

  function parseUsBiz(orgRows, prodRows) {
    var industry = "";
    var mainBiz = "";
    if (Array.isArray(orgRows) && orgRows.length && orgRows[0]) {
      industry = String(orgRows[0].BELONG_INDUSTRY || "").trim();
      mainBiz = String(orgRows[0].ORG_PROFILE || "").trim().replace(/\s+/g, " ");
    }
    var bizDate = "";
    var bizItems = [];
    if (Array.isArray(prodRows) && prodRows.length) {
      var latestDate = "";
      prodRows.forEach(function (r) {
        if (!r || String(r.IS_TOTAL) === "1") return;
        var dt = cleanIsoDate(r.REPORT_DATE);
        if (dt && dt > latestDate) latestDate = dt;
      });
      bizDate = latestDate;
      var seen = {};
      prodRows.forEach(function (r) {
        if (!r || String(r.IS_TOTAL) === "1") return;
        if (cleanIsoDate(r.REPORT_DATE) !== latestDate) return;
        var name = String(r.PRODUCT_NAME || "").trim();
        if (!name || name === "总计" || name === "合计" || /^其中[:：]/.test(name) || seen[name]) return;
        var ratio = toFinNum(r.MBI_RATIO);
        if (ratio === null || ratio <= 0) return;
        seen[name] = true;
        var pct = ratio <= 1.05 ? ratio * 100 : ratio;
        bizItems.push({ name: name, ratio: Math.round(pct * 10) / 10 });
      });
      bizItems.sort(function (a, b) { return b.ratio - a.ratio; });
      bizItems = bizItems.slice(0, 3);
    }
    return { industry: industry, mainBiz: mainBiz, bizDate: bizDate, bizItems: bizItems };
  }

  function parseUsMainInd(rows) {
    if (!Array.isArray(rows) || !rows.length || !rows[0]) {
      return { latestDate: "", latestGm: null, latestNm: null, dpsTtm: null, divRate: null };
    }
    var r = rows[0];
    var dt = cleanIsoDate(r.REPORT_DATE);
    var gm = toFinNum(r.SALE_GPR);
    var rev = toFinNum(r.TURNOVER);
    var ni = toFinNum(r.HOLDER_PROFIT);
    var nm = (rev !== null && rev > 0 && ni !== null) ? Math.round((ni / rev) * 1000) / 10 : null;
    var dps = toFinNum(r.DPS_USD);
    var dr = toFinNum(r.DIVIDEND_RATE);
    return {
      latestDate: dt,
      latestGm: gm !== null && gm >= -200 && gm <= 100 ? Math.round(gm * 10) / 10 : null,
      latestNm: nm !== null && nm >= -500 && nm <= 500 ? nm : null,
      dpsTtm: dps !== null && dps > 0 ? Math.round(dps * 10000) / 10000 : null,
      divRate: dr !== null && dr > 0 && dr <= 100 ? Math.round(dr * 100) / 100 : null
    };
  }

  function shortUsDivProfile(raw) {
    var s = String(raw || "").trim();
    if (!s) return "";
    // 把 "每1股派0.25美元股息" 压缩为 "每股派$0.25"
    var m = /每\s*1\s*股派\s*([0-9.]+)\s*美元/.exec(s);
    if (m) return "每股派$" + m[1];
    return s.replace(/股息$/, "");
  }

  function parseUsDividends(rows) {
    if (!Array.isArray(rows) || !rows.length) {
      return { latestDiv: null, divHistory: [], divPaused: false };
    }
    var seen = {};
    var valid = [];
    rows.forEach(function (r) {
      if (!r) return;
      var tp = String(r.ASSIGN_TYPE || "").trim();
      var exp = String(r.PLAN_EXPLAIN || "").trim();
      if (tp && !/cash|现金/i.test(tp) && !/派/.test(exp)) return;
      if (!exp) return;
      var exDate = cleanIsoDate(r.EX_DIVIDEND_DATE);
      var key = exDate + "|" + exp;
      if (seen[key]) return;
      seen[key] = true;
      valid.push({
        exDate: exDate,
        period: String(r.ASSIGN_PERIOD || "").trim(),
        profile: shortUsDivProfile(exp),
        fullProfile: exp
      });
    });
    if (!valid.length) return { latestDiv: null, divHistory: [], divPaused: false };
    var latest = valid[0];
    var divPaused = false;
    if (latest.exDate) {
      var exMs = Date.parse(latest.exDate + "T00:00:00Z");
      if (isFinite(exMs) && (Date.now() - exMs) > 400 * 86400000) {
        divPaused = true;
      }
    }
    return { latestDiv: latest, divHistory: valid.slice(0, 4), divPaused: divPaused };
  }

  function parseUsHolders(rows, dateKey, nameKey, ratioKey, tagKey) {
    if (!Array.isArray(rows) || !rows.length) {
      return { endDate: "", top5Sum: null, items: [] };
    }
    var groups = {};
    var dates = [];
    rows.forEach(function (r) {
      if (!r) return;
      var dt = cleanIsoDate(r[dateKey]);
      var nm = String(r[nameKey] || "").trim();
      var ratio = toFinNum(r[ratioKey]);
      if (!dt || !nm || ratio === null || ratio <= 0) return;
      if (!groups[dt]) {
        groups[dt] = [];
        dates.push(dt);
      }
      groups[dt].push({ name: nm, ratio: ratio, tag: tagKey ? String(r[tagKey] || "").trim() : "" });
    });
    dates.sort(function (a, b) { return b.localeCompare(a); });
    if (!dates.length) return { endDate: "", top5Sum: null, items: [] };
    var chosenDate = dates[0];
    for (var i = 0; i < dates.length; i++) {
      if (groups[dates[i]].length >= 5) {
        chosenDate = dates[i];
        break;
      }
    }
    var list = groups[chosenDate].slice().sort(function (a, b) { return b.ratio - a.ratio; });
    var seenName = {};
    var items = [];
    var sum = 0;
    for (var j = 0; j < list.length && items.length < 5; j++) {
      var it = list[j];
      var norm = it.name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, "");
      if (!norm || seenName[norm]) continue;
      seenName[norm] = true;
      var r2 = Math.round(it.ratio * 100) / 100;
      items.push({ rank: items.length + 1, name: it.name, ratio: r2, tag: it.tag });
      sum += it.ratio;
    }
    return {
      endDate: chosenDate,
      top5Sum: items.length ? Math.round(sum * 100) / 100 : null,
      items: items
    };
  }

  var usExtQueue = [];
  var usExtActive = 0;

  function drainUsExtQueue() {
    while (usExtActive < 3 && usExtQueue.length) {
      var sym = usExtQueue.shift();
      fetchUsExt(sym);
    }
  }

  function fetchUsExt(sym) {
    var s = String(sym || "").toUpperCase();
    if (!s || isCnSym(s) || isHkSym(s)) return;
    var existing = store.usExt[s];
    if (existing && (existing.status === "loading" || (existing.status === "ok" && isNum(existing.ts) && (Date.now() - existing.ts) < CN_EXT_TTL))) {
      return;
    }
    var fin = store.finBySym[s];
    var item = store.usBySym[s];
    var ex = (fin && fin.ex) || (item && item.ex) || "";
    store.usExt[s] = { status: "loading", klineStatus: "loading", kline: [] };
    usExtActive++;

    var emCode = s.replace(/-/g, ".");
    var filt = '(SECURITY_CODE="' + emCode + '")';
    var pOrg = fetchEmDc("RPT_USF10_INFO_ORGPROFILE", filt, "BELONG_INDUSTRY,ORG_PROFILE", "", "", 1).catch(function () { return null; });
    var pProd = fetchEmDc("RPT_USF10_INFO_PRODUCTSTRUCTURE", filt, "REPORT_DATE,PRODUCT_NAME,MBI_RATIO,IS_TOTAL", "REPORT_DATE,MBI_RATIO", "-1,-1", 15).catch(function () { return null; });
    var pMain = fetchEmDc("RPT_USF10_DATA_MAININDICATOR", filt, "REPORT_DATE,SALE_GPR,TURNOVER,HOLDER_PROFIT,DPS_USD,DIVIDEND_RATE", "REPORT_DATE", "-1", 2).catch(function () { return null; });
    var pDiv = fetchEmDc("RPT_USF10_INFO_DIVIDEND", filt, "EX_DIVIDEND_DATE,ASSIGN_TYPE,PLAN_EXPLAIN,ASSIGN_PERIOD", "EX_DIVIDEND_DATE", "-1", 10).catch(function () { return null; });
    var pInst = fetchEmDc("RPT_USF10_SH_ORGHOLDDETAILS", filt, "REPORT_DATE,ORG_NAME,HOLD_RATIO", "REPORT_DATE,HOLD_RATIO", "-1,-1", 20).catch(function () { return null; });
    var pMajor = fetchEmDc("RPT_PCUSF10_STOCK_HOLDERS", filt, "END_DATE,HOLDER_NAME,TOTAL_EQUITY_RATIO,EQUITY_TYPE", "END_DATE,TOTAL_EQUITY_RATIO", "-1,-1", 25).catch(function () { return null; });
    var pKline = fetchUsKline(s, ex).catch(function () { return null; });

    Promise.all([pOrg, pProd, pMain, pDiv, pInst, pMajor, pKline]).then(function (res) {
      var orgRows = res[0], prodRows = res[1], mainRows = res[2], divRows = res[3], instRows = res[4], majorRows = res[5], klineBars = res[6];
      var anyOk = !!(orgRows || prodRows || mainRows || divRows || instRows || majorRows || (klineBars && klineBars.length));
      if (!anyOk) {
        store.usExt[s] = { status: "err", klineStatus: "err", kline: [] };
        return;
      }
      var biz = parseUsBiz(orgRows, prodRows);
      var main = parseUsMainInd(mainRows);
      var div = parseUsDividends(divRows);
      var instHolders = parseUsHolders(instRows, "REPORT_DATE", "ORG_NAME", "HOLD_RATIO", "");
      var majorHolders = parseUsHolders(majorRows, "END_DATE", "HOLDER_NAME", "TOTAL_EQUITY_RATIO", "EQUITY_TYPE");
      store.usExt[s] = {
        status: "ok",
        ts: Date.now(),
        industry: biz.industry,
        mainBiz: biz.mainBiz,
        bizDate: biz.bizDate,
        bizItems: biz.bizItems,
        latestDate: main.latestDate,
        latestGm: main.latestGm,
        latestNm: main.latestNm,
        dpsTtm: main.dpsTtm,
        divRate: main.divRate,
        latestDiv: div.latestDiv,
        divHistory: div.divHistory,
        divPaused: div.divPaused,
        instHolders: instHolders,
        majorHolders: majorHolders,
        klineStatus: klineBars && klineBars.length >= 2 ? "ok" : "err",
        lastClose: klineBars && klineBars.length ? klineBars[klineBars.length - 1].c : null,
        kline: klineBars || []
      };
      saveUsExtCache();
    }).catch(function () {
      store.usExt[s] = { status: "err", klineStatus: "err", kline: [] };
    }).then(function () {
      usExtActive = Math.max(0, usExtActive - 1);
      drainUsExtQueue();
      if (!isCnMarket() && !isHkMarket()) patchCardEl(s);
    });
  }

  function enrichUsCard(sym) {
    var s = String(sym || "").toUpperCase();
    if (!s || isCnSym(s) || isHkSym(s)) return;
    var cur = store.usExt[s];
    if (cur && (cur.status === "loading" || (cur.status === "ok" && isNum(cur.ts) && (Date.now() - cur.ts) < CN_EXT_TTL))) {
      return;
    }
    if (usExtQueue.indexOf(s) < 0) usExtQueue.push(s);
    drainUsExtQueue();
  }

  // ---------------------------------------------------------------- HK-share live enrichment (CORS direct)
  function fetchHkKline(sym) {
    var c5 = hkCode5Of(sym);
    if (!c5) return Promise.resolve([]);
    return loadSharedKline("HK", sym, "HKEX", function () {
      var u = "https://web.ifzq.gtimg.cn/appstock/app/hkfqkline/get?param=hk" + encodeURIComponent(c5) + ",day,,,260,qfq";
      return fetchWithTimeoutJson(u, 10000).then(parseTencentKline).catch(function () { return []; });
    });
  }

  function parseHkBiz(orgRows, prodRows) {
    var industry = "";
    var mainBiz = "";
    if (Array.isArray(orgRows) && orgRows.length && orgRows[0]) {
      industry = String(orgRows[0].BELONG_INDUSTRY || "").trim();
      mainBiz = String(orgRows[0].MAIN_BUSINESS || orgRows[0].ORG_PROFILE || "").trim().replace(/\s+/g, " ");
    }
    var bizDate = "";
    var bizItems = [];
    if (Array.isArray(prodRows) && prodRows.length) {
      var latestDate = "";
      prodRows.forEach(function (r) {
        if (!r || String(r.IS_TOTAL) === "1") return;
        var dt = cleanIsoDate(r.REPORT_DATE);
        if (dt && dt > latestDate) latestDate = dt;
      });
      bizDate = latestDate;
      var seen = {};
      prodRows.forEach(function (r) {
        if (!r || String(r.IS_TOTAL) === "1") return;
        if (cleanIsoDate(r.REPORT_DATE) !== latestDate) return;
        var name = String(r.PRODUCT_NAME_SIMPLE || r.PRODUCT_NAME || "").trim();
        if (!name || name === "总计" || name === "合计" || /^其中[:：]/.test(name) || seen[name]) return;
        var ratio = toFinNum(r.MBI_RATIO);
        if (ratio === null || ratio <= 0) return;
        seen[name] = true;
        var pct = ratio <= 1.05 ? ratio * 100 : ratio;
        bizItems.push({ name: name, ratio: Math.round(pct * 10) / 10 });
      });
      bizItems.sort(function (a, b) { return b.ratio - a.ratio; });
      bizItems = bizItems.slice(0, 3);
    }
    return { industry: industry, mainBiz: mainBiz, bizDate: bizDate, bizItems: bizItems };
  }

  function parseHkMainInd(rows) {
    if (!Array.isArray(rows) || !rows.length || !rows[0]) {
      return { latestPeriod: "", latestDate: "", latestGm: null, latestNm: null, dpsHkd: null, divRate: null };
    }
    var r = rows[0];
    var dt = cleanIsoDate(r.REPORT_DATE);
    var rtype = String(r.REPORT_TYPE || "").trim();
    var gm = toFinNum(r.GROSS_PROFIT_RATIO);
    var nm = toFinNum(r.NET_PROFIT_RATIO);
    if (nm === null) {
      var rev = toFinNum(r.OPERATE_INCOME);
      var ni = toFinNum(r.HOLDER_PROFIT);
      if (rev !== null && rev > 0 && ni !== null) nm = (ni / rev) * 100;
    }
    var dps = toFinNum(r.DPS_HKD);
    var dr = toFinNum(r.DIVIDEND_RATE);
    return {
      latestPeriod: rtype || (dt ? ("截至 " + dt.slice(0, 7)) : ""),
      latestDate: dt,
      latestGm: gm !== null && gm >= -200 && gm <= 100 ? Math.round(gm * 10) / 10 : null,
      latestNm: nm !== null && nm >= -500 && nm <= 500 ? Math.round(nm * 10) / 10 : null,
      dpsHkd: dps !== null && dps > 0 ? Math.round(dps * 10000) / 10000 : null,
      divRate: dr !== null && dr > 0 && dr <= 100 ? Math.round(dr * 100) / 100 : null
    };
  }

  function shortHkDivProfile(raw) {
    var s = String(raw || "").trim();
    if (!s) return "";
    var idx = s.indexOf("(");
    var idx2 = s.indexOf("（");
    var cut = idx >= 0 && idx2 >= 0 ? Math.min(idx, idx2) : (idx >= 0 ? idx : idx2);
    var core = cut > 0 ? s.slice(0, cut).trim() : s;
    return core.replace(/每股派港币\s*([0-9.]+)\s*元/, "每股派HK$$$1")
      .replace(/每股派人民币\s*([0-9.]+)\s*元/, "每股派¥$1")
      .replace(/每股派美元\s*([0-9.]+)\s*元/, "每股派$$$1");
  }

  function parseHkDividends(rows) {
    if (!Array.isArray(rows) || !rows.length) {
      return { latestDiv: null, divHistory: [], divPaused: false };
    }
    var seen = {};
    var valid = [];
    rows.forEach(function (r) {
      if (!r) return;
      if (String(r.IS_DIVIDEND) === "0") return;
      var prog = String(r.ASSIGN_PROGRESS || "").trim();
      if (/不分配|取消|不派/.test(prog)) return;
      var exp = String(r.PLAN_EXPLAIN || "").trim();
      if (!exp || /不派/.test(exp)) return;
      var exDate = cleanIsoDate(r.EX_DIVIDEND_DATE);
      var period = String(r.ASSIGN_PERIOD || "").trim();
      var key = (exDate || period) + "|" + exp;
      if (seen[key]) return;
      seen[key] = true;
      valid.push({
        exDate: exDate,
        period: period,
        progress: prog,
        profile: shortHkDivProfile(exp),
        fullProfile: exp
      });
    });
    if (!valid.length) return { latestDiv: null, divHistory: [], divPaused: false };
    var latest = valid[0];
    var divPaused = false;
    if (latest.exDate) {
      var exMs = Date.parse(latest.exDate + "T00:00:00Z");
      if (isFinite(exMs) && (Date.now() - exMs) > 420 * 86400000) {
        divPaused = true;
      }
    }
    return { latestDiv: latest, divHistory: valid.slice(0, 4), divPaused: divPaused };
  }

  function parseHkHolders(rows, directOnly) {
    if (!Array.isArray(rows) || !rows.length) {
      return { endDate: "", top5Sum: null, items: [] };
    }
    var groups = {};
    var dates = [];
    rows.forEach(function (r) {
      if (!r) return;
      var dt = cleanIsoDate(r.REPORT_DATE) || cleanIsoDate(r.NOTICE_DATE);
      var nm = String(r.HOLDER_NAME || "").trim();
      var ratio = toFinNum(r.TOTAL_SHARES_RATIO);
      if (!dt || !nm || ratio === null || ratio <= 0) return;
      if (!groups[dt]) {
        groups[dt] = [];
        dates.push(dt);
      }
      groups[dt].push({
        name: nm,
        ratio: ratio,
        isDirect: String(r.IS_ZJ) === "1",
        tag: String(r.HOLD_IDENTITY || "").trim()
      });
    });
    dates.sort(function (a, b) { return b.localeCompare(a); });
    if (!dates.length) return { endDate: "", top5Sum: null, items: [] };
    var chosenDate = dates[0];
    var pool = groups[chosenDate].slice();
    if (directOnly) {
      var directs = pool.filter(function (x) { return x.isDirect; });
      if (directs.length) pool = directs;
    }
    pool.sort(function (a, b) { return b.ratio - a.ratio; });
    var seenName = {};
    var items = [];
    var sum = 0;
    for (var j = 0; j < pool.length && items.length < 5; j++) {
      var it = pool[j];
      var norm = it.name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, "");
      if (!norm || seenName[norm]) continue;
      seenName[norm] = true;
      var r2 = Math.round(it.ratio * 100) / 100;
      items.push({ rank: items.length + 1, name: it.name, ratio: r2, tag: it.tag });
      sum += it.ratio;
    }
    return {
      endDate: chosenDate,
      top5Sum: items.length ? Math.round(sum * 100) / 100 : null,
      items: items
    };
  }

  var hkExtQueue = [];
  var hkExtActive = 0;

  function drainHkExtQueue() {
    while (hkExtActive < 3 && hkExtQueue.length) {
      var sym = hkExtQueue.shift();
      fetchHkExt(sym);
    }
  }

  function fetchHkExt(sym) {
    var s = String(sym || "").toUpperCase();
    var sc = hkSecuCode(s);
    if (!sc) return;
    var existing = store.hkExt[s];
    if (existing && (existing.status === "loading" || (existing.status === "ok" && isNum(existing.ts) && (Date.now() - existing.ts) < CN_EXT_TTL))) {
      return;
    }
    store.hkExt[s] = { status: "loading", klineStatus: "loading", kline: [] };
    hkExtActive++;

    var filt = '(SECUCODE="' + sc + '")';
    var pOrg = fetchEmDc("RPT_HKF10_INFO_ORGPROFILE", filt, "BELONG_INDUSTRY,MAIN_BUSINESS,ORG_PROFILE", "", "", 1).catch(function () { return null; });
    var pProd = fetchEmDc("RPT_HKF10_INFO_PRODUCTSTRUCTURE", filt, "REPORT_DATE,PRODUCT_NAME_SIMPLE,MBI_RATIO,IS_TOTAL", "REPORT_DATE,MBI_RATIO", "-1,-1", 15).catch(function () { return null; });
    var pMain = fetchEmDc("RPT_HKF10_FN_MAININDICATOR", filt, "REPORT_DATE,REPORT_TYPE,GROSS_PROFIT_RATIO,NET_PROFIT_RATIO,OPERATE_INCOME,HOLDER_PROFIT,DPS_HKD,DIVIDEND_RATE", "REPORT_DATE", "-1", 2).catch(function () { return null; });
    var pDiv = fetchEmDc("RPT_HKF10_INFO_DIVIDEND", filt, "EX_DIVIDEND_DATE,ASSIGN_PERIOD,PLAN_EXPLAIN,ASSIGN_PROGRESS,IS_DIVIDEND", "EX_DIVIDEND_DATE", "-1", 10).catch(function () { return null; });
    var pHold = fetchEmDc("RPT_HKF10_EQUITYCHG_HOLDER", filt, "REPORT_DATE,NOTICE_DATE,HOLDER_NAME,TOTAL_SHARES_RATIO,HOLD_IDENTITY,IS_ZJ", "REPORT_DATE,TOTAL_SHARES_RATIO", "-1,-1", 30).catch(function () { return null; });
    var pKline = fetchHkKline(s).catch(function () { return null; });

    Promise.all([pOrg, pProd, pMain, pDiv, pHold, pKline]).then(function (res) {
      var orgRows = res[0], prodRows = res[1], mainRows = res[2], divRows = res[3], holdRows = res[4], klineBars = res[5];
      var anyOk = !!(orgRows || prodRows || mainRows || divRows || holdRows || (klineBars && klineBars.length));
      if (!anyOk) {
        store.hkExt[s] = { status: "err", klineStatus: "err", kline: [] };
        return;
      }
      var biz = parseHkBiz(orgRows, prodRows);
      var main = parseHkMainInd(mainRows);
      var div = parseHkDividends(divRows);
      var directHolders = parseHkHolders(holdRows, true);
      var allHolders = parseHkHolders(holdRows, false);
      store.hkExt[s] = {
        status: "ok",
        ts: Date.now(),
        industry: biz.industry,
        mainBiz: biz.mainBiz,
        bizDate: biz.bizDate,
        bizItems: biz.bizItems,
        latestPeriod: main.latestPeriod,
        latestDate: main.latestDate,
        latestGm: main.latestGm,
        latestNm: main.latestNm,
        dpsHkd: main.dpsHkd,
        divRate: main.divRate,
        latestDiv: div.latestDiv,
        divHistory: div.divHistory,
        divPaused: div.divPaused,
        directHolders: directHolders,
        allHolders: allHolders,
        klineStatus: klineBars && klineBars.length >= 2 ? "ok" : "err",
        lastClose: klineBars && klineBars.length ? klineBars[klineBars.length - 1].c : null,
        kline: klineBars || []
      };
      saveHkExtCache();
    }).catch(function () {
      store.hkExt[s] = { status: "err", klineStatus: "err", kline: [] };
    }).then(function () {
      hkExtActive = Math.max(0, hkExtActive - 1);
      drainHkExtQueue();
      if (isHkMarket()) patchCardEl(s);
    });
  }

  function enrichHkCard(sym) {
    var s = String(sym || "").toUpperCase();
    if (!isHkSym(s)) return;
    var cur = store.hkExt[s];
    if (cur && (cur.status === "loading" || (cur.status === "ok" && isNum(cur.ts) && (Date.now() - cur.ts) < CN_EXT_TTL))) {
      return;
    }
    if (hkExtQueue.indexOf(s) < 0) hkExtQueue.push(s);
    drainHkExtQueue();
  }

  // 当 ext 条目从精简后的 sessionStorage 恢复且尚未持有 K 线数组时，在展开 6M/12M K 线面板时按需懒加载
  function ensureCardKline(sym) {
    var s = String(sym || "").toUpperCase();
    if (!s) return Promise.resolve([]);
    var isCn = isCnSym(s), isHk = isHkSym(s);
    var extMap = isCn ? store.cnExt : isHk ? store.hkExt : store.usExt;
    var ext = extMap[s];
    if (!ext || ext.status !== "ok") return Promise.resolve([]);
    if (Array.isArray(ext.kline) && ext.kline.length >= 2) return Promise.resolve(ext.kline);
    if (ext.klineStatus === "loading") return Promise.resolve([]);
    ext.klineStatus = "loading";
    var fin = getFin(s);
    var item = isCn ? store.cnBySym[s] : isHk ? store.hkBySym[s] : store.usBySym[s];
    var ex = (fin && fin.ex) || (item && item.ex) || "";
    var req = isCn ? fetchCnKline(s, ex) : isHk ? fetchHkKline(s) : fetchUsKline(s, ex);
    return req.then(function (bars) {
      var arr = Array.isArray(bars) ? bars : [];
      ext.kline = arr;
      ext.klineStatus = arr.length >= 2 ? "ok" : "err";
      if (arr.length && isNum(arr[arr.length - 1].c)) ext.lastClose = arr[arr.length - 1].c;
      if ((isCn && isCnMarket()) || (isHk && isHkMarket()) || (!isCn && !isHk && !isCnMarket() && !isHkMarket())) {
        patchCardEl(s);
      }
      return arr;
    }).catch(function () {
      ext.klineStatus = "err";
      if ((isCn && isCnMarket()) || (isHk && isHkMarket()) || (!isCn && !isHk && !isCnMarket() && !isHkMarket())) {
        patchCardEl(s);
      }
      return [];
    });
  }

  // ---------------------------------------------------------------- deterministic evidence-backed analysis (ZERO fabrication)
  function getFin(sym) {
    if (isCnSym(sym)) return store.cnFinBySym[sym] || null;
    if (isHkSym(sym)) return store.hkFinBySym[sym] || null;
    return store.finBySym[sym] || store.shardData[sym] || null;
  }

  function getConfigNote(sym) {
    var SD = window.StockDash;
    if (!SD || !SD.state || !SD.state.config || !Array.isArray(SD.state.config.watchlist)) return "";
    var list = SD.state.config.watchlist;
    for (var i = 0; i < list.length; i++) {
      if (list[i].ticker === sym && list[i].note) return list[i].note;
    }
    return "";
  }

  function formatPeriodText(fin, marketKind) {
    if (!fin) {
      if (marketKind === true || marketKind === "CN") return "暂无 A 股年报索引";
      if (marketKind === "HK") return "暂无港股年报索引";
      return "暂无 SEC XBRL 年报";
    }
    if (fin.end) return "财年截至 " + fin.end;
    return fin.period || "最新财年";
  }

  function isFinancialCompany(sub) {
    if (!sub || sub.status !== "ok") return false;
    var sicNum = parseInt(sub.sic, 10);
    if (isFinite(sicNum) && sicNum >= 6000 && sicNum <= 6999) return true;
    var desc = String(sub.sicDesc || "");
    return /bank|insur|financ|broker|credit|reit|real estate investment|savings|depository|mortgage/i.test(desc);
  }

  function isCnFinancialCompany(fin) {
    var ind = fin && fin.ind ? String(fin.ind) : "";
    return /银行|保险|证券|多元金融|信托/.test(ind);
  }

  function isHkFinancialCompany(fin) {
    var s = ((fin && fin.orgType) || "") + " " + ((fin && fin.ind) || "");
    return /银行|保险|证券|其他金融|多元金融|信托/.test(s);
  }

  function analyzeCompany(fin, sub) {
    var strengths = [];
    var weaknesses = [];
    var risks = [];

    if (!fin) {
      return {
        strengths: ["暂未在 SEC EDGAR XBRL 财报库中检索到该标的的标准化美元年报（可能为 ETF、ETN、基金、新上市或非标准申报主体）"],
        weaknesses: ["缺少 SEC XBRL 标准化财务科目，无法自动对比现金流与盈利能力"],
        risks: ["信息披露口径差异：建议直接点击下方 SEC EDGAR 链接核查原始申报文件"]
      };
    }

    var p = formatPeriodText(fin, false);
    var isFin = isFinancialCompany(sub);
    var formLabel = (sub && sub.form10k) || "10-K";
    var cur = fin.cur || "USD";
    var fmtMoney = function (v, signed) { return fmtAmt(v, signed, cur); };

    // --- 优势（仅当官方 SEC 指标明确满足条件时列出，绝不编造） ---
    if (isNum(fin.ocf) && fin.ocf > 0) {
      strengths.push("经营现金流为正：" + fmtMoney(fin.ocf, true) + "（" + p + "，主营业务实现正向现金流入）");
    }
    if (isNum(fin.fcf) && fin.fcf > 0) {
      strengths.push("自由现金流为正：" + fmtMoney(fin.fcf, true) + "（扣除资本开支 " + fmtMoney(fin.capex, false) + " 后仍实现净流入）");
    }
    if (isNum(fin.revYoY) && fin.revYoY >= 10) {
      strengths.push("营收较上期高速增长：" + fmtPct(fin.revYoY, true) + "（" + p + " 营收 " + fmtMoney(fin.rev, false) + "）");
    } else if (isNum(fin.revYoY) && fin.revYoY > 0) {
      strengths.push("营收保持正增长：" + fmtPct(fin.revYoY, true) + "（" + p + " 营收 " + fmtMoney(fin.rev, false) + "）");
    }
    if (isNum(fin.gm) && fin.gm >= 50) {
      strengths.push("毛利率处于高水平：" + fmtPct(fin.gm, false) + "（毛利 " + fmtMoney(fin.gp, false) + "）");
    } else if (isNum(fin.gm) && fin.gm >= 35) {
      strengths.push("毛利率稳健：" + fmtPct(fin.gm, false));
    }
    if (isNum(fin.nm) && fin.nm >= 15) {
      strengths.push("盈利能力突出：净利率 " + fmtPct(fin.nm, false) + "，净利润 " + fmtMoney(fin.ni, true));
    } else if (isNum(fin.ni) && fin.ni > 0) {
      strengths.push("实现正向盈利：净利润 " + fmtMoney(fin.ni, true) + (isNum(fin.nm) ? "（净利率 " + fmtPct(fin.nm, false) + "）" : ""));
    }
    if (isNum(fin.cash) && isNum(fin.liab) && fin.cash > fin.liab) {
      strengths.push("现金储备覆盖全部负债：现金 " + fmtMoney(fin.cash, false) + " > 总负债 " + fmtMoney(fin.liab, false));
    } else if (!isFin && isNum(fin.dta) && fin.dta < 35) {
      strengths.push("资产负债率较低：" + fmtPct(fin.dta, false) + "，财务结构稳健");
    }
    if (isNum(fin.rd) && isNum(fin.rev) && fin.rev > 0 && (fin.rd / fin.rev) >= 0.1 && ((isNum(fin.ni) && fin.ni > 0) || (isNum(fin.ocf) && fin.ocf > 0))) {
      strengths.push("持续保持高强度研发投入：" + fmtMoney(fin.rd, false) + "（占营收 " + fmtPct(fin.rd / fin.rev * 100, false) + "）");
    }
    if (!strengths.length) {
      strengths.push("已按 SEC XBRL 披露 " + p + " 官方财报，核心正向财务亮点暂不突出，可展开查看完整财务明细");
    }

    // --- 不足（仅由真实负向或偏弱 SEC 指标客观陈述） ---
    if (isNum(fin.ocf) && fin.ocf < 0) {
      weaknesses.push("经营现金流为负：" + fmtMoney(fin.ocf, true) + "（" + p + " 主营业务现金净流出）");
    }
    if (isNum(fin.fcf) && fin.fcf < 0) {
      weaknesses.push("自由现金流为负：" + fmtMoney(fin.fcf, true) + "（资本开支 " + fmtMoney(fin.capex, false) + " 高于经营现金流）");
    }
    if (isNum(fin.ni) && fin.ni < 0) {
      weaknesses.push("净利润录得亏损：" + fmtMoney(fin.ni, true) + (isNum(fin.nm) ? "（净利率 " + fmtPct(fin.nm, false) + "）" : ""));
    }
    if (isNum(fin.revYoY) && fin.revYoY < 0) {
      weaknesses.push("营收同比下降：" + fmtPct(fin.revYoY, true) + "（" + p + "，上期 " + fmtMoney(fin.revPrev, false) + " → 本期 " + fmtMoney(fin.rev, false) + "）");
    }
    if (isNum(fin.gm) && fin.gm < 20) {
      weaknesses.push("毛利率偏低：" + fmtPct(fin.gm, false) + "（盈利缓冲空间较薄）");
    }
    if (!isFin && isNum(fin.dta) && fin.dta >= 70) {
      weaknesses.push("资产负债率偏高：" + fmtPct(fin.dta, false) + "（总负债 " + fmtMoney(fin.liab, false) + " / 总资产 " + fmtMoney(fin.assets, false) + "）");
    }
    if (!weaknesses.length) {
      weaknesses.push("按已披露 " + p + " 核心财务指标暂未触发负现金流、亏损、营收下滑" + (isFin ? "等弱项" : "或高负债弱项"));
    }

    // --- 风险（严格陈述客观财报事实 + 引导阅读官方 SEC 10-K/20-F Item 1A） ---
    if (isNum(fin.ocf) && fin.ocf < 0) {
      risks.push("经营现金流净流出：" + p + " 净流出 " + fmtMoney(fin.ocf, true) + (isNum(fin.cash) ? "，期末现金 " + fmtMoney(fin.cash, false) : ""));
    }
    if (isNum(fin.fcf) && fin.fcf < 0 && isNum(fin.ocf) && fin.ocf > 0) {
      risks.push("资本开支（" + fmtMoney(fin.capex, false) + "）高于经营现金流，导致自由现金流为负（" + fmtMoney(fin.fcf, true) + "）");
    }
    if (isNum(fin.ni) && fin.ni < 0) {
      risks.push("盈利承压：" + p + " 录得净亏损 " + fmtMoney(fin.ni, true));
    }
    if (!isFin && isNum(fin.dta) && fin.dta >= 75) {
      risks.push("负债占比偏高：资产负债率达 " + fmtPct(fin.dta, false) + "（总负债 " + fmtMoney(fin.liab, false) + "）");
    } else if (isFin && isNum(fin.dta) && fin.dta >= 70) {
      risks.push("金融/保险类机构负债结构受业务属性影响，资产负债率 " + fmtPct(fin.dta, false) + " 不直接等同于高杠杆风险，请结合官方 " + formLabel + " 监管资本披露阅读");
    }
    if (isNum(fin.revYoY) && fin.revYoY <= -10) {
      risks.push("营收同比下降 " + fmtPct(fin.revYoY, true) + "（" + p + "，上期 " + fmtMoney(fin.revPrev, false) + " → 本期 " + fmtMoney(fin.rev, false) + "）");
    }
    if (!risks.length) {
      risks.push("按已披露核心财务指标暂未触发负现金流/亏损" + (isFin ? "" : "/高负债") + "预警，请结合官方 " + formLabel + " Item 1A 风险披露阅读");
    }

    return { strengths: strengths, weaknesses: weaknesses, risks: risks };
  }

  function analyzeCnCompany(fin) {
    var strengths = [];
    var weaknesses = [];
    var risks = [];

    if (!fin) {
      return {
        strengths: ["暂未在 A 股年报三表索引中检索到该标的的完整年报数据（可能为次新股、停牌/退市整理或尚未发布完整年报）"],
        weaknesses: ["缺少标准化年报三表科目，无法自动对比现金流与盈利能力"],
        risks: ["信息披露口径差异：建议直接点击下方巨潮资讯链接核查官方年报与最新公告"]
      };
    }

    var p = formatPeriodText(fin, true);
    var isFin = isCnFinancialCompany(fin);
    var fmtMoney = function (v, signed) { return fmtCny(v, signed); };

    // --- 优势 ---
    if (isNum(fin.ocf) && fin.ocf > 0) {
      strengths.push("经营现金流为正：" + fmtMoney(fin.ocf, true) + "（" + p + "，主营业务实现正向现金流入）");
    }
    if (isNum(fin.fcf) && fin.fcf > 0) {
      strengths.push("自由现金流为正：" + fmtMoney(fin.fcf, true) + "（扣除购建长期资产开支 " + fmtMoney(fin.capex, false) + " 后仍实现净流入）");
    }
    if (isNum(fin.revYoY) && fin.revYoY >= 10) {
      strengths.push("营收较上期高速增长：" + fmtPct(fin.revYoY, true) + "（" + p + " 营收 " + fmtMoney(fin.rev, false) + "）");
    } else if (isNum(fin.revYoY) && fin.revYoY > 0) {
      strengths.push("营收保持正增长：" + fmtPct(fin.revYoY, true) + "（" + p + " 营收 " + fmtMoney(fin.rev, false) + "）");
    }
    if (!isFin && isNum(fin.gm) && fin.gm >= 50) {
      strengths.push("毛利率处于高水平：" + fmtPct(fin.gm, false) + "（毛利 " + fmtMoney(fin.gp, false) + "）");
    } else if (!isFin && isNum(fin.gm) && fin.gm >= 35) {
      strengths.push("毛利率稳健：" + fmtPct(fin.gm, false));
    }
    if (isNum(fin.nm) && fin.nm >= 15) {
      strengths.push("盈利能力突出：归母净利率 " + fmtPct(fin.nm, false) + "，归母净利润 " + fmtMoney(fin.ni, true));
    } else if (isNum(fin.ni) && fin.ni > 0) {
      strengths.push("实现正向盈利：归母净利润 " + fmtMoney(fin.ni, true) + (isNum(fin.nm) ? "（归母净利率 " + fmtPct(fin.nm, false) + "）" : ""));
    }
    if (isNum(fin.cash) && isNum(fin.liab) && fin.cash > fin.liab) {
      strengths.push("货币资金覆盖全部负债：货币资金 " + fmtMoney(fin.cash, false) + " > 总负债 " + fmtMoney(fin.liab, false));
    } else if (!isFin && isNum(fin.dta) && fin.dta < 35) {
      strengths.push("资产负债率较低：" + fmtPct(fin.dta, false) + "，财务结构稳健");
    }
    if (!strengths.length) {
      strengths.push("已收录 " + p + " 经审计年报数据，核心正向财务亮点暂不突出，可展开查看完整财务明细");
    }

    // --- 不足 ---
    if (isNum(fin.ocf) && fin.ocf < 0) {
      weaknesses.push("经营现金流为负：" + fmtMoney(fin.ocf, true) + "（" + p + " 主营业务现金净流出）");
    }
    if (isNum(fin.fcf) && fin.fcf < 0) {
      weaknesses.push("自由现金流为负：" + fmtMoney(fin.fcf, true) + "（资本开支 " + fmtMoney(fin.capex, false) + " 高于经营现金流）");
    }
    if (isNum(fin.ni) && fin.ni < 0) {
      weaknesses.push("归母净利润录得亏损：" + fmtMoney(fin.ni, true) + (isNum(fin.nm) ? "（归母净利率 " + fmtPct(fin.nm, false) + "）" : ""));
    } else if (isNum(fin.ni) && fin.ni > 0 && isNum(fin.deductNi) && fin.deductNi < 0) {
      weaknesses.push("扣非归母净利润为负：" + fmtMoney(fin.deductNi, true) + "（主业扣非亏损，盈利依赖非经常性损益）");
    }
    if (isNum(fin.revYoY) && fin.revYoY < 0) {
      weaknesses.push("营收同比下降：" + fmtPct(fin.revYoY, true) + "（" + p + (isNum(fin.revPrev) ? "，上期 " + fmtMoney(fin.revPrev, false) + " → 本期 " + fmtMoney(fin.rev, false) : "") + "）");
    }
    if (!isFin && isNum(fin.gm) && fin.gm < 20) {
      weaknesses.push("毛利率偏低：" + fmtPct(fin.gm, false) + "（盈利缓冲空间较薄）");
    }
    if (!isFin && isNum(fin.dta) && fin.dta >= 70) {
      weaknesses.push("资产负债率偏高：" + fmtPct(fin.dta, false) + "（总负债 " + fmtMoney(fin.liab, false) + " / 总资产 " + fmtMoney(fin.assets, false) + "）");
    }
    if (!weaknesses.length) {
      weaknesses.push("按已披露 " + p + " 核心财务指标暂未触发负现金流、亏损、营收下滑" + (isFin ? "等弱项" : "或高负债弱项"));
    }

    // --- 风险 ---
    if (isNum(fin.ocf) && fin.ocf < 0) {
      risks.push("经营现金流净流出：" + p + " 净流出 " + fmtMoney(fin.ocf, true) + (isNum(fin.cash) ? "，期末货币资金 " + fmtMoney(fin.cash, false) : ""));
    }
    if (isNum(fin.fcf) && fin.fcf < 0 && isNum(fin.ocf) && fin.ocf > 0) {
      risks.push("资本开支（" + fmtMoney(fin.capex, false) + "）高于经营现金流，导致自由现金流为负（" + fmtMoney(fin.fcf, true) + "）");
    }
    if (isNum(fin.ni) && fin.ni < 0) {
      risks.push("盈利承压：" + p + " 归母净亏损 " + fmtMoney(fin.ni, true));
    } else if (isNum(fin.ni) && fin.ni > 0 && isNum(fin.deductNi) && fin.deductNi < 0) {
      risks.push("扣非盈利质量提示：归母净利润为正但扣非归母净利润为 " + fmtMoney(fin.deductNi, true) + "，建议核查年报非经常性损益明细");
    }
    if (!isFin && isNum(fin.dta) && fin.dta >= 75) {
      risks.push("负债占比偏高：资产负债率达 " + fmtPct(fin.dta, false) + "（总负债 " + fmtMoney(fin.liab, false) + "）");
    } else if (isFin && isNum(fin.dta) && fin.dta >= 70) {
      risks.push("金融/保险/券商类机构负债结构受业务属性影响，资产负债率 " + fmtPct(fin.dta, false) + " 不直接等同于高杠杆风险，请结合官方年报监管资本披露阅读");
    }
    if (isNum(fin.revYoY) && fin.revYoY <= -10) {
      risks.push("营收同比下降 " + fmtPct(fin.revYoY, true) + "（" + p + (isNum(fin.revPrev) ? "，上期 " + fmtMoney(fin.revPrev, false) + " → 本期 " + fmtMoney(fin.rev, false) : "") + "）");
    }
    if (!risks.length) {
      risks.push("按已披露核心财务指标暂未触发负现金流/亏损" + (isFin ? "" : "/高负债") + "预警，请结合巨潮资讯官方年报风险提示阅读");
    }

    return { strengths: strengths, weaknesses: weaknesses, risks: risks };
  }

  function analyzeHkCompany(fin) {
    var strengths = [];
    var weaknesses = [];
    var risks = [];

    if (!fin) {
      return {
        strengths: ["暂未在港股年报索引中检索到该标的的完整年报数据（可能为次新股、ETF、停牌或尚未发布最新年报）"],
        weaknesses: ["缺少标准化港股年报财务科目，无法自动对比现金流与盈利能力"],
        risks: ["信息披露口径差异：建议直接点击下方披露易链接核查官方年报与最新公告"]
      };
    }

    var p = formatPeriodText(fin, "HK");
    var isFin = isHkFinancialCompany(fin);
    var fmtMoney = function (v, signed) { return fmtCny(v, signed); };

    if (isNum(fin.ocf) && fin.ocf > 0) {
      strengths.push("经营现金流为正：" + fmtMoney(fin.ocf, true) + "（" + p + "，主营业务实现正向现金流入）");
    }
    if (isNum(fin.fcf) && fin.fcf > 0) {
      strengths.push("自由现金流为正：" + fmtMoney(fin.fcf, true) + "（扣除资本开支 " + fmtMoney(fin.capex, false) + " 后仍实现净流入）");
    }
    if (isNum(fin.revYoY) && fin.revYoY >= 10) {
      strengths.push("营收较上期高速增长：" + fmtPct(fin.revYoY, true) + "（" + p + " 营收 " + fmtMoney(fin.rev, false) + "）");
    } else if (isNum(fin.revYoY) && fin.revYoY > 0) {
      strengths.push("营收保持正增长：" + fmtPct(fin.revYoY, true) + "（" + p + " 营收 " + fmtMoney(fin.rev, false) + "）");
    }
    if (!isFin && isNum(fin.gm) && fin.gm >= 50) {
      strengths.push("毛利率处于高水平：" + fmtPct(fin.gm, false));
    } else if (!isFin && isNum(fin.gm) && fin.gm >= 35) {
      strengths.push("毛利率稳健：" + fmtPct(fin.gm, false));
    }
    if (isNum(fin.nm) && fin.nm >= 15) {
      strengths.push("盈利能力突出：净利率 " + fmtPct(fin.nm, false) + "，归母净利润 " + fmtMoney(fin.ni, true));
    } else if (isNum(fin.ni) && fin.ni > 0) {
      strengths.push("实现正向盈利：归母净利润 " + fmtMoney(fin.ni, true) + (isNum(fin.nm) ? "（净利率 " + fmtPct(fin.nm, false) + "）" : ""));
    }
    if (isNum(fin.roe) && fin.roe >= 15) {
      strengths.push("净资产收益率较高：ROE " + fmtPct(fin.roe, false));
    }
    if (isNum(fin.divRate) && fin.divRate >= 4) {
      strengths.push("股息回报较高：股息率 " + fin.divRate.toFixed(2) + "%" + (isNum(fin.dpsHkd) ? "（年每股派息 HK$" + fin.dpsHkd.toFixed(2) + "）" : ""));
    }
    if (isNum(fin.cash) && isNum(fin.liab) && fin.cash > fin.liab) {
      strengths.push("期末现金覆盖全部负债：期末现金 " + fmtMoney(fin.cash, false) + " > 总负债 " + fmtMoney(fin.liab, false));
    } else if (!isFin && isNum(fin.dta) && fin.dta < 35) {
      strengths.push("资产负债率较低：" + fmtPct(fin.dta, false) + "，财务结构稳健");
    }
    if (!strengths.length) {
      strengths.push("已收录 " + p + " 港股年报数据，核心正向财务亮点暂不突出，可展开查看完整财务明细");
    }

    if (isNum(fin.ocf) && fin.ocf < 0) {
      weaknesses.push("经营现金流为负：" + fmtMoney(fin.ocf, true) + "（" + p + " 主营业务现金净流出）");
    }
    if (isNum(fin.fcf) && fin.fcf < 0) {
      weaknesses.push("自由现金流为负：" + fmtMoney(fin.fcf, true) + "（资本开支 " + fmtMoney(fin.capex, false) + " 高于经营现金流）");
    }
    if (isNum(fin.ni) && fin.ni < 0) {
      weaknesses.push("归母净利润录得亏损：" + fmtMoney(fin.ni, true) + (isNum(fin.nm) ? "（净利率 " + fmtPct(fin.nm, false) + "）" : ""));
    }
    if (isNum(fin.revYoY) && fin.revYoY < 0) {
      weaknesses.push("营收同比下降：" + fmtPct(fin.revYoY, true) + "（" + p + (isNum(fin.revPrev) ? "，上期 " + fmtMoney(fin.revPrev, false) + " → 本期 " + fmtMoney(fin.rev, false) : "") + "）");
    }
    if (!isFin && isNum(fin.gm) && fin.gm < 20) {
      weaknesses.push("毛利率偏低：" + fmtPct(fin.gm, false) + "（盈利缓冲空间较薄）");
    }
    if (!isFin && isNum(fin.dta) && fin.dta >= 70) {
      weaknesses.push("资产负债率偏高：" + fmtPct(fin.dta, false) + "（总负债 " + fmtMoney(fin.liab, false) + " / 总资产 " + fmtMoney(fin.assets, false) + "）");
    }
    if (!weaknesses.length) {
      weaknesses.push("按已披露 " + p + " 核心财务指标暂未触发负现金流、亏损、营收下滑" + (isFin ? "等弱项" : "或高负债弱项"));
    }

    if (isNum(fin.ocf) && fin.ocf < 0) {
      risks.push("经营现金流净流出：" + p + " 净流出 " + fmtMoney(fin.ocf, true) + (isNum(fin.cash) ? "，期末现金 " + fmtMoney(fin.cash, false) : ""));
    }
    if (isNum(fin.fcf) && fin.fcf < 0 && isNum(fin.ocf) && fin.ocf > 0) {
      risks.push("资本开支（" + fmtMoney(fin.capex, false) + "）高于经营现金流，导致自由现金流为负（" + fmtMoney(fin.fcf, true) + "）");
    }
    if (isNum(fin.ni) && fin.ni < 0) {
      risks.push("盈利承压：" + p + " 归母净亏损 " + fmtMoney(fin.ni, true));
    }
    if (!isFin && isNum(fin.dta) && fin.dta >= 75) {
      risks.push("负债占比偏高：资产负债率达 " + fmtPct(fin.dta, false) + "（总负债 " + fmtMoney(fin.liab, false) + "）");
    } else if (isFin && isNum(fin.dta) && fin.dta >= 70) {
      risks.push("银行/保险/金融类机构负债结构受业务属性影响，资产负债率 " + fmtPct(fin.dta, false) + " 不直接等同于高杠杆风险，请结合港交所年报监管资本披露阅读");
    }
    if (isNum(fin.revYoY) && fin.revYoY <= -10) {
      risks.push("营收同比下降 " + fmtPct(fin.revYoY, true) + "（" + p + (isNum(fin.revPrev) ? "，上期 " + fmtMoney(fin.revPrev, false) + " → 本期 " + fmtMoney(fin.rev, false) : "") + "）");
    }
    if (!risks.length) {
      risks.push("按已披露核心财务指标暂未触发负现金流/亏损" + (isFin ? "" : "/高负债") + "预警，请结合港交所披露易官方年报风险提示阅读");
    }

    return { strengths: strengths, weaknesses: weaknesses, risks: risks };
  }

  // ---------------------------------------------------------------- filtering & searching
  function searchUniverse(q) {
    var s = toSimp(String(q || "").trim()).toLowerCase();
    if (!s) return [];
    var t1 = [], t2 = [], t3 = [], t4 = [];
    var isCn = isCnMarket();
    var isHk = isHkMarket();
    var list = isCn ? store.cnList : isHk ? store.hkList : store.usList;
    var sDigits = isHk && /^\d+$/.test(s) ? s.replace(/^0+/, "") : "";
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      var sl = it.sym.toLowerCase();
      var codeL = (isCn || isHk) ? String(it.code || "").toLowerCase() : "";
      var code4L = isHk ? String(it.code4 || "").toLowerCase() : "";
      var codeTrim = isHk && codeL ? codeL.replace(/^0+/, "") : "";
      if (sl === s || (codeL && codeL === s) || (code4L && code4L === s) || (sDigits && codeTrim === sDigits)) t1.push(it);
      else if (sl.indexOf(s) === 0 || (codeL && codeL.indexOf(s) === 0) || (code4L && code4L.indexOf(s) === 0)) t2.push(it);
      else if (sl.indexOf(s) > 0 || ((isCn || isHk) && it.zh && toSimp(it.zh).toLowerCase().indexOf(s) === 0)) t3.push(it);
      else if (it.hay.indexOf(s) >= 0) t4.push(it);
    }
    return t1.concat(t2, t3, t4).slice(0, 20);
  }

  var indMemo = { ref: null, list: [] };
  function industryOptionsFor(rows) {
    if (indMemo.ref === rows) return indMemo.list;
    var counts = {};
    (rows || []).forEach(function (r) {
      var ind = r && r.ind ? String(r.ind).trim() : "";
      if (!ind) return;
      counts[ind] = (counts[ind] || 0) + 1;
    });
    var list = Object.keys(counts).map(function (k) { return { name: k, count: counts[k] }; });
    list.sort(function (a, b) { return b.count - a.count || a.name.localeCompare(b.name); });
    indMemo.ref = rows;
    indMemo.list = list;
    return list;
  }

  function isRowFinancial(r, isCn, isHk) {
    if (isCn) return isCnFinancialCompany(r);
    if (isHk) return isHkFinancialCompany(r);
    var sub = r && r.cik ? store.subs[r.cik] : null;
    return isFinancialCompany(sub);
  }

  var filterMemo = { key: "", rows: null, finRef: null };
  function filteredRows() {
    var isCn = isCnMarket();
    var isHk = isHkMarket();
    var baseRows = isCn ? store.cnFinRows : isHk ? store.hkFinRows : store.finRows;
    var mKey = ui.market + "|" + ui.cfFilter + "|" + ui.exFilter + "|" + ui.profFilter + "|" + ui.indFilter + "|" + ui.qualFilter + "|" + ui.sortBy;
    if (filterMemo.finRef === baseRows && filterMemo.key === mKey && filterMemo.rows) {
      return filterMemo.rows;
    }
    var out = baseRows.filter(function (r) {
      if (ui.cfFilter === "ocf_pos" && !(isNum(r.ocf) && r.ocf > 0)) return false;
      if (ui.cfFilter === "ocf_neg" && !(isNum(r.ocf) && r.ocf < 0)) return false;
      if (ui.cfFilter === "fcf_pos" && !(isNum(r.fcf) && r.fcf > 0)) return false;
      if (ui.cfFilter === "fcf_neg" && !(isNum(r.fcf) && r.fcf < 0)) return false;
      if (ui.exFilter !== "all") {
        if (isHk) {
          var finCo = isHkFinancialCompany(r);
          if (ui.exFilter === "fin" && !finCo) return false;
          if (ui.exFilter === "non_fin" && finCo) return false;
        } else if (r.ex !== ui.exFilter) {
          return false;
        }
      }
      if (ui.profFilter === "ni_pos" && !(isNum(r.ni) && r.ni > 0)) return false;
      if (ui.profFilter === "ni_neg" && !(isNum(r.ni) && r.ni < 0)) return false;
      if (ui.profFilter === "rev_up" && !(isNum(r.revYoY) && r.revYoY > 0)) return false;
      if ((isCn || isHk) && ui.indFilter !== "all") {
        if (String(r.ind || "").trim() !== ui.indFilter) return false;
      }
      if (ui.qualFilter !== "all") {
        var rowFin = isRowFinancial(r, isCn, isHk);
        if (ui.qualFilter === "gm_35" && (rowFin || !isNum(r.gm) || r.gm < 35)) return false;
        if (ui.qualFilter === "nm_15" && (!isNum(r.nm) || r.nm < 15)) return false;
        if (ui.qualFilter === "dta_50" && (rowFin || !isNum(r.dta) || r.dta > 50 || r.dta < 0)) return false;
        if (ui.qualFilter === "roe_15" && (!isNum(r.roe) || r.roe < 15)) return false;
        if (ui.qualFilter === "div_3" && (!isNum(r.divRate) || r.divRate < 3)) return false;
      }
      return true;
    });

    var key, dir, nonFinOnly = false;
    if (ui.sortBy === "ocf_asc") { key = "ocf"; dir = 1; }
    else if (ui.sortBy === "fcf_desc") { key = "fcf"; dir = -1; }
    else if (ui.sortBy === "fcf_asc") { key = "fcf"; dir = 1; }
    else if (ui.sortBy === "rev_desc") { key = "rev"; dir = -1; }
    else if (ui.sortBy === "yoy_desc") { key = "revYoY"; dir = -1; }
    else if (ui.sortBy === "gm_desc") { key = "gm"; dir = -1; nonFinOnly = true; }
    else if (ui.sortBy === "nm_desc") { key = "nm"; dir = -1; }
    else if (ui.sortBy === "dta_asc") { key = "dta"; dir = 1; nonFinOnly = true; }
    else if (ui.sortBy === "roe_desc") { key = "roe"; dir = -1; }
    else if (ui.sortBy === "div_desc") { key = "divRate"; dir = -1; }
    else { key = "ocf"; dir = -1; }

    // 美股按 CIK 去重多类股（如 GOOG / GOOGL、BRK.A / BRK.B），优先保留无点号/主类代码
    function sharePriority(sym) {
      if (sym === "GOOGL" || sym === "BRK.B") return 0;
      if (sym.indexOf(".") < 0 && sym.indexOf("-") < 0) return 1;
      return 2;
    }
    out.sort(function (a, b) {
      var av = (nonFinOnly && isRowFinancial(a, isCn, isHk)) ? null : a[key];
      var bv = (nonFinOnly && isRowFinancial(b, isCn, isHk)) ? null : b[key];
      var an = isNum(av), bn = isNum(bv);
      if (an !== bn) return an ? -1 : 1;
      if (!an) return a.sym.localeCompare(b.sym);
      var diff = (av - bv) * dir;
      if (diff !== 0) return diff;
      if (!isCn && !isHk) {
        var pa = sharePriority(a.sym), pb = sharePriority(b.sym);
        if (pa !== pb) return pa - pb;
      }
      return a.sym.localeCompare(b.sym);
    });

    var finalRows;
    if (isCn || isHk) {
      finalRows = out;
    } else {
      var seenCik = {};
      finalRows = [];
      for (var i = 0; i < out.length; i++) {
        var r = out[i];
        if (r.cik) {
          if (seenCik[r.cik]) continue;
          seenCik[r.cik] = true;
        }
        finalRows.push(r);
      }
    }
    filterMemo.finRef = baseRows;
    filterMemo.key = mKey;
    filterMemo.rows = finalRows;
    return finalRows;
  }

  // ---------------------------------------------------------------- navigation to stock detail
  function openStockDetail(sym) {
    var cn = isCnSym(sym);
    var hk = isHkSym(sym);
    var item = cn ? store.cnBySym[sym] : hk ? store.hkBySym[sym] : store.usBySym[sym];
    var displayName = item ? (item.zh || item.en || sym) : sym;
    // [FIX-H3] 透传交易所代码 item.ex，避免 openPreview 缺失交易所拼出 ":SYMBOL" 导致 TradingView 全部失效
    var ex = (item && item.ex) || (hk ? "HKEX" : "");
    if (window.StockDash && window.StockDash.state) {
      window.StockDash.state.stockSub = "market";
    }
    if (window.StockDashHooks && window.StockDashHooks.openPreview) {
      window.StockDashHooks.openPreview(sym, displayName, ex);
    }
  }

  // ---------------------------------------------------------------- rendering
  function cfBadgeHtml(label, val, missingText, cur) {
    if (!isNum(val)) {
      return '<div class="sc-cf-item sc-cf-na">' +
        '<div class="sc-cf-lbl">' + esc(label) + '</div>' +
        '<div class="sc-cf-val muted">' + esc(missingText) + '</div>' +
      '</div>';
    }
    var cls = val > 0 ? "sc-cf-pos" : val < 0 ? "sc-cf-neg" : "sc-cf-na";
    var pill = val > 0 ? '<span class="sc-pill sc-pill-pos">为正</span>' : val < 0 ? '<span class="sc-pill sc-pill-neg">为负</span>' : '<span class="sc-pill">持平</span>';
    return '<div class="sc-cf-item ' + cls + '">' +
      '<div class="sc-cf-lbl">' + esc(label) + ' ' + pill + '</div>' +
      '<div class="sc-cf-val num">' + esc(fmtAmt(val, true, cur)) + '</div>' +
    '</div>';
  }

  function renderDimRow(kind, label, list, expanded) {
    if (!expanded) {
      var extra = list.length > 1 ? ' <span class="sc-more-badge">+' + (list.length - 1) + '</span>' : "";
      return '<div class="sc-dim sc-dim-' + kind + '">' +
        '<span class="sc-dim-tag">' + label + '</span>' +
        '<span class="sc-dim-txt">' + esc(list[0]) + extra + '</span>' +
      '</div>';
    }
    return '<div class="sc-dim sc-dim-' + kind + ' sc-dim-full">' +
      '<div class="sc-dim-tag">' + label + '</div>' +
      '<ul class="sc-dim-ul">' + list.map(function (t) { return '<li>' + esc(t) + '</li>'; }).join("") + '</ul>' +
    '</div>';
  }

  function fmtPriceCur(v, cur) {
    if (!isNum(v)) return "—";
    var symPfx = cur === "USD" ? "$" : cur === "HKD" ? "HK$" : "¥";
    if (v >= 1000) return symPfx + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return symPfx + v.toFixed(v < 1 ? 3 : 2);
  }

  function sliceCnKline(bars, range) {
    if (!Array.isArray(bars) || !bars.length) return [];
    var months = range === "12M" ? 12 : 6;
    var lastD = bars[bars.length - 1].d;
    var lastMs = Date.parse(lastD + "T00:00:00Z");
    if (!isFinite(lastMs)) {
      return bars.slice(range === "12M" ? -250 : -125);
    }
    var dt = new Date(lastMs);
    dt.setUTCMonth(dt.getUTCMonth() - months);
    var cut = dt.toISOString().slice(0, 10);
    var out = bars.filter(function (b) { return b.d >= cut; });
    return out.length >= 2 ? out : bars.slice(range === "12M" ? -250 : -125);
  }

  function renderCnMiniKline(ext, range, sym, currency) {
    var cur = currency === "USD" ? "USD" : currency === "HKD" ? "HKD" : "CNY";
    var r = range === "12M" ? "12M" : "6M";
    var rangeBtns =
      '<div class="sc-seg" role="group" aria-label="K线时间范围">' +
        '<button type="button" class="sc-seg-btn' + (r === "6M" ? " is-active" : "") + '" data-sc-krange="6M" data-sc-sym="' + esc(sym) + '" aria-pressed="' + (r === "6M") + '">6个月</button>' +
        '<button type="button" class="sc-seg-btn' + (r === "12M" ? " is-active" : "") + '" data-sc-krange="12M" data-sc-sym="' + esc(sym) + '" aria-pressed="' + (r === "12M") + '">12个月</button>' +
      '</div>';

    if (!ext || ext.status === "loading" || ext.klineStatus === "loading" || ext.klineStatus === "idle") {
      return '<div class="sc-subpanel" data-sc-stop="1">' +
        '<div class="sc-sub-hd"><span class="sc-sub-title">前复权日 K 线</span>' + rangeBtns + '</div>' +
        '<div class="sc-sub-empty muted">正在从腾讯证券加载前复权日 K 线…</div>' +
      '</div>';
    }

    var allBars = Array.isArray(ext.kline) ? ext.kline : [];
    var bars = sliceCnKline(allBars, r);
    if (bars.length < 2) {
      return '<div class="sc-subpanel" data-sc-stop="1">' +
        '<div class="sc-sub-hd"><span class="sc-sub-title">前复权日 K 线</span>' + rangeBtns + '</div>' +
        '<div class="sc-sub-empty muted">暂无 K 线数据（可能停牌、退市或接口受限） ' +
          '<button type="button" class="sc-mini-link" data-sc-cn-retry="1" data-sc-sym="' + esc(sym) + '">重试</button>' +
        '</div>' +
      '</div>';
    }

    var first = bars[0], last = bars[bars.length - 1];
    var chgPct = first.c > 0 ? ((last.c - first.c) / first.c * 100) : null;
    var n = bars.length;
    // 在完整 260 根上先算 MA20，并将其纳入 Y 轴范围，避免急涨急跌时 MA20 纵向越界或压入成交量区
    var startOffset = allBars.length - n;
    var sum20 = 0;
    var ma20All = new Array(allBars.length);
    for (var m = 0; m < allBars.length; m++) {
      sum20 += allBars[m].c;
      if (m >= 20) sum20 -= allBars[m - 20].c;
      ma20All[m] = m >= 19 ? sum20 / 20 : null;
    }

    var hi = -Infinity, lo = Infinity, maxVol = 0;
    for (var i = 0; i < n; i++) {
      if (bars[i].h > hi) hi = bars[i].h;
      if (bars[i].l < lo) lo = bars[i].l;
      if (bars[i].v > maxVol) maxVol = bars[i].v;
    }
    if (!isFinite(hi) || !isFinite(lo)) { hi = last.c; lo = last.c; }
    var scaleHi = hi, scaleLo = lo;
    for (var sIdx = 0; sIdx < n; sIdx++) {
      var mvScale = ma20All[startOffset + sIdx];
      if (isNum(mvScale)) {
        if (mvScale > scaleHi) scaleHi = mvScale;
        if (mvScale < scaleLo) scaleLo = mvScale;
      }
    }
    var span = scaleHi - scaleLo;
    if (span <= 0) span = Math.max(scaleHi * 0.02, 0.01);
    var pMax = scaleHi + span * 0.04;
    var pMin = Math.max(0, scaleLo - span * 0.04);
    var pSpan = pMax - pMin || 1;

    var W = 360, H = 132, padL = 4, padR = 46, padT = 8, priceH = 88, volTop = 104, volH = 22;
    var plotW = W - padL - padR;
    var step = plotW / n;
    var bodyW = Math.max(1.2, Math.min(5, step * 0.66));

    function xAt(idx) { return padL + (idx + 0.5) * step; }
    function yPrice(p) {
      var rawY = padT + (1 - (p - pMin) / pSpan) * priceH;
      return Math.max(padT, Math.min(padT + priceH, rawY));
    }

    var yMid = padT + priceH / 2;
    var pMid = (pMax + pMin) / 2;
    var gridSvg =
      '<line x1="' + padL + '" y1="' + padT + '" x2="' + (W - padR) + '" y2="' + padT + '" class="sc-kl-grid"/>' +
      '<line x1="' + padL + '" y1="' + yMid.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + yMid.toFixed(1) + '" class="sc-kl-grid"/>' +
      '<line x1="' + padL + '" y1="' + (padT + priceH) + '" x2="' + (W - padR) + '" y2="' + (padT + priceH) + '" class="sc-kl-grid"/>' +
      '<text x="' + (W - padR + 4) + '" y="' + (padT + 4) + '" class="sc-kl-lbl">' + esc(pMax >= 100 ? pMax.toFixed(1) : pMax.toFixed(2)) + '</text>' +
      '<text x="' + (W - padR + 4) + '" y="' + (yMid + 3).toFixed(1) + '" class="sc-kl-lbl">' + esc(pMid >= 100 ? pMid.toFixed(1) : pMid.toFixed(2)) + '</text>' +
      '<text x="' + (W - padR + 4) + '" y="' + (padT + priceH + 2) + '" class="sc-kl-lbl">' + esc(pMin >= 100 ? pMin.toFixed(1) : pMin.toFixed(2)) + '</text>';

    var candles = [];
    var vols = [];
    var maPts = [];

    for (var k = 0; k < n; k++) {
      var b = bars[k];
      var cx = xAt(k);
      var up = b.c >= b.o;
      var cls = up ? "sc-kl-up" : "sc-kl-dn";
      var yH = yPrice(b.h), yL = yPrice(b.l), yO = yPrice(b.o), yC = yPrice(b.c);
      var top = Math.min(yO, yC);
      var bh = Math.max(1, Math.abs(yC - yO));
      candles.push(
        '<line x1="' + cx.toFixed(1) + '" y1="' + yH.toFixed(1) + '" x2="' + cx.toFixed(1) + '" y2="' + yL.toFixed(1) + '" class="' + cls + '"/>' +
        '<rect x="' + (cx - bodyW / 2).toFixed(1) + '" y="' + top.toFixed(1) + '" width="' + bodyW.toFixed(1) + '" height="' + bh.toFixed(1) + '" class="' + cls + '"/>'
      );
      if (maxVol > 0 && b.v > 0) {
        var vh = Math.max(1, (b.v / maxVol) * volH);
        vols.push(
          '<rect x="' + (cx - bodyW / 2).toFixed(1) + '" y="' + (volTop + volH - vh).toFixed(1) + '" width="' + bodyW.toFixed(1) + '" height="' + vh.toFixed(1) + '" class="' + cls + ' sc-kl-vol"/>'
        );
      }
      var mv = ma20All[startOffset + k];
      if (isNum(mv)) {
        maPts.push(cx.toFixed(1) + "," + yPrice(mv).toFixed(1));
      }
    }

    var maSvg = maPts.length >= 2 ? '<polyline fill="none" class="sc-kl-ma" points="' + maPts.join(" ") + '"/>' : "";
    var chgCls = !isNum(chgPct) ? "muted" : chgPct > 0 ? "up" : chgPct < 0 ? "down" : "muted";

    return '<div class="sc-subpanel" data-sc-stop="1">' +
      '<div class="sc-sub-hd">' +
        '<div class="sc-kl-stats num">' +
          '<strong>' + esc(fmtPriceCur(last.c, cur)) + '</strong>' +
          '<span class="' + chgCls + '">' + esc(fmtPct(chgPct, true)) + '</span>' +
          '<span class="muted">高 ' + esc(fmtPriceCur(hi, cur)) + ' · 低 ' + esc(fmtPriceCur(lo, cur)) + '</span>' +
        '</div>' +
        rangeBtns +
      '</div>' +
      '<svg class="sc-kl-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(sym) + ' 近' + (r === "12M" ? "12" : "6") + '个月前复权日K线">' +
        gridSvg + candles.join("") + maSvg + vols.join("") +
      '</svg>' +
      '<div class="sc-kl-ft muted num">' +
        '<span>' + esc(first.d) + '</span>' +
        '<span>前复权日K · MA20 · 腾讯证券（' + n + '个交易日）</span>' +
        '<span>' + esc(last.d) + '</span>' +
      '</div>' +
    '</div>';
  }

  function renderCnHoldersPanel(ext, mode, sym) {
    var m = mode === "free" ? "free" : "all";
    var toggleHtml =
      '<div class="sc-seg" role="group" aria-label="前五大股东口径">' +
        '<button type="button" class="sc-seg-btn' + (m === "all" ? " is-active" : "") + '" data-sc-hmode="all" data-sc-sym="' + esc(sym) + '" aria-pressed="' + (m === "all") + '">总股本</button>' +
        '<button type="button" class="sc-seg-btn' + (m === "free" ? " is-active" : "") + '" data-sc-hmode="free" data-sc-sym="' + esc(sym) + '" aria-pressed="' + (m === "free") + '">流通股</button>' +
      '</div>';

    if (!ext || ext.status === "loading") {
      return '<div class="sc-subpanel" data-sc-stop="1">' +
        '<div class="sc-sub-hd"><span class="sc-sub-title">Top5 持仓明细</span>' + toggleHtml + '</div>' +
        '<div class="sc-sub-empty muted">正在从东方财富 F10 获取最新股东持股明细…</div>' +
      '</div>';
    }
    var bucket = m === "free" ? ext.freeHolders : ext.holders;
    var items = (bucket && bucket.items) || [];
    var endDate = (bucket && bucket.endDate) || "";
    var titleText = (m === "free" ? "前五大流通股东" : "前五大股东") +
      (bucket && isNum(bucket.top5Sum) ? " · 合计 " + bucket.top5Sum.toFixed(2) + "%" : "") +
      (endDate ? "（截至 " + endDate + "）" : "");

    if (!items.length) {
      return '<div class="sc-subpanel" data-sc-stop="1">' +
        '<div class="sc-sub-hd"><span class="sc-sub-title">' + esc(titleText) + '</span>' + toggleHtml + '</div>' +
        '<div class="sc-sub-empty muted">暂无该口径股东持股披露</div>' +
      '</div>';
    }

    var rowsHtml = items.map(function (h) {
      var w = Math.max(2, Math.min(100, h.ratio));
      return '<div class="sc-h-row">' +
        '<span class="sc-h-rk">' + esc(h.rank) + '</span>' +
        '<span class="sc-h-nm" title="' + esc(h.name) + '">' + esc(h.name) + '</span>' +
        '<span class="sc-h-bar"><i style="width:' + w.toFixed(1) + '%"></i></span>' +
        '<span class="sc-h-pct num">' + esc(h.ratio.toFixed(2)) + '%</span>' +
      '</div>';
    }).join("");

    return '<div class="sc-subpanel" data-sc-stop="1">' +
      '<div class="sc-sub-hd"><span class="sc-sub-title">' + esc(titleText) + '</span>' + toggleHtml + '</div>' +
      '<div class="sc-h-list">' + rowsHtml + '</div>' +
    '</div>';
  }

  function renderCnDivPanel(ext, sym) {
    if (!ext || ext.status === "loading") {
      return '<div class="sc-subpanel" data-sc-stop="1">' +
        '<div class="sc-sub-hd"><span class="sc-sub-title">分红派息记录</span></div>' +
        '<div class="sc-sub-empty muted">正在从东方财富数据中心获取分红明细…</div>' +
      '</div>';
    }
    var list = (ext && ext.divHistory) || [];
    if (!list.length) {
      return '<div class="sc-subpanel" data-sc-stop="1">' +
        '<div class="sc-sub-hd"><span class="sc-sub-title">分红派息记录</span></div>' +
        '<div class="sc-sub-empty muted">近期暂无已公告的现金分红方案 ' +
          (ext.status === "err" ? '<button type="button" class="sc-mini-link" data-sc-cn-retry="1" data-sc-sym="' + esc(sym) + '">重试</button>' : "") +
        '</div>' +
      '</div>';
    }
    var lastClose = (ext.kline && ext.kline.length) ? ext.kline[ext.kline.length - 1].c : (isNum(ext.lastClose) ? ext.lastClose : null);
    var ttmText = "";
    if (isNum(ext.ttmDivPerShare) && ext.ttmDivPerShare > 0) {
      var yld = (!ext.ttmHasBonusShare && isNum(lastClose) && lastClose > 0)
        ? " · 估算 TTM 股息率 " + (ext.ttmDivPerShare / lastClose * 100).toFixed(2) + "%"
        : (ext.ttmHasBonusShare ? "（含送转股，未估算股息率）" : "");
      ttmText = "近12月已除权每股派息 ¥" + ext.ttmDivPerShare.toFixed(2) + yld;
    }
    var rowsHtml = list.map(function (d) {
      return '<div class="sc-div-row">' +
        '<span class="sc-div-rd num">' + esc(d.reportDate || "—") + '</span>' +
        '<span class="sc-div-pf" title="' + esc(d.fullProfile) + '">' + esc(d.profile) + '</span>' +
        '<span class="sc-div-ex muted num">' + esc(d.exDate ? ("除权 " + d.exDate) : (d.progress || "待除权")) + '</span>' +
      '</div>';
    }).join("");
    return '<div class="sc-subpanel" data-sc-stop="1">' +
      '<div class="sc-sub-hd"><span class="sc-sub-title">近 ' + list.length + ' 期现金分红（东方财富数据中心）</span></div>' +
      (ttmText ? '<div class="sc-div-ttm muted num">' + esc(ttmText) + '</div>' : "") +
      '<div class="sc-div-list">' + rowsHtml + '</div>' +
    '</div>';
  }

  function renderCnCard(sym) {
    var item = store.cnBySym[sym] || { sym: sym, code: cnCodeOf(sym), zh: "", en: "", ex: "" };
    var fin = getFin(sym);
    var ext = store.cnExt[sym] || null;
    var note = getConfigNote(sym);
    var expanded = !!ui.expandedCards[sym];
    var hMode = ui.cnHolderMode[sym] === "free" ? "free" : "all";
    var activePanel = ui.cnPanel[sym] || "";
    var kRange = ui.cnKlineRange[sym] === "12M" ? "12M" : "6M";
    var analysis = analyzeCnCompany(fin);

    var code = (fin && fin.code) || item.code || cnCodeOf(sym);
    var exCode = (fin && fin.ex) || item.ex || "";
    var exText = cnExLabel(exCode, sym);
    var titleMain = item.zh || sym;
    var periodText = formatPeriodText(fin, true) + (fin && fin.noticeDate ? " · 公告日 " + fin.noticeDate : "");

    // 1. 核心业务（行业 + 官方主营业务简述 + 主营产品构成前 3 占比）
    var bizParts = [];
    if (note) bizParts.push('<strong>' + esc(note) + '</strong><span class="muted">（看板摘要）</span>');
    if (fin && fin.ind) bizParts.push('<span class="sc-ind-tag">' + esc(fin.ind) + '</span>');
    if (ext && ext.status === "ok" && ext.mainBiz) {
      bizParts.push('<span>' + esc(ext.mainBiz) + '</span>');
    } else if (ext && ext.status === "loading") {
      bizParts.push('<span class="muted">正在加载主营业务与收入构成…</span>');
    } else if (!fin || !fin.ind) {
      bizParts.push('<span class="muted">暂无行业与主营披露</span>');
    }
    var bizChipsHtml = "";
    if (ext && ext.status === "ok" && ext.bizItems && ext.bizItems.length) {
      bizChipsHtml = '<div class="sc-biz-chips">' +
        ext.bizItems.map(function (b) {
          return '<span class="sc-biz-chip">' + esc(b.name) + ' <b class="num">' + esc(b.ratio.toFixed(1)) + '%</b></span>';
        }).join("") +
        (ext.bizDate ? '<span class="sc-biz-dt muted">(' + esc(ext.bizDate) + ')</span>' : "") +
      '</div>';
    }

    // 2. 最新利润率 / 分红 / Top5 持仓 主视图摘要条
    var isExtLoading = !ext || ext.status === "loading";
    var isExtErr = ext && ext.status === "err";
    var isFinCo = isCnFinancialCompany(fin);

    // 2a. 最新利润率（优先最新季报销售毛利率/销售净利率，缺失回退年报；金融类机构屏蔽毛利率）
    var marginSub = "最新季报";
    var marginValHtml = "";
    if (ext && ext.status === "ok" && (isNum(ext.latestGm) || isNum(ext.latestNm))) {
      marginSub = ext.latestPeriod || "最新财报";
      var gmStr = !isFinCo && isNum(ext.latestGm) ? fmtPct(ext.latestGm, false) : "—";
      var nmStr = isNum(ext.latestNm) ? fmtPct(ext.latestNm, false) : "—";
      marginValHtml = '<div class="sc-snap-val num">毛利 ' + esc(gmStr) + ' / 净利 ' + esc(nmStr) + '</div>' +
        '<div class="sc-snap-hint muted">销售口径' + (isNum(ext.latestPnm) ? (' · 归母 ' + esc(fmtPct(ext.latestPnm, false))) : "") + '</div>';
    } else if (isExtLoading) {
      marginValHtml = '<div class="sc-snap-val muted">加载中…</div>' +
        (fin ? '<div class="sc-snap-hint muted num">年报 毛 ' + esc(isFinCo ? "—" : fmtPct(fin.gm, false)) + ' / 归母 ' + esc(fmtPct(fin.nm, false)) + '</div>' : "");
    } else {
      marginSub = (fin && fin.period) || "年报";
      marginValHtml = '<div class="sc-snap-val num">毛利 ' + esc(fin && !isFinCo ? fmtPct(fin.gm, false) : "—") + ' / 归母 ' + esc(fin ? fmtPct(fin.nm, false) : "—") + '</div>' +
        '<div class="sc-snap-hint muted">年报口径</div>';
    }

    // 2b. 分红（最新方案 + TTM 股息率估算）
    var divSub = "最新分红";
    var divValHtml = "";
    var lastClose = (ext && ext.kline && ext.kline.length) ? ext.kline[ext.kline.length - 1].c : (ext && isNum(ext.lastClose) ? ext.lastClose : null);
    if (ext && ext.status === "ok") {
      if (ext.latestDiv) {
        divSub = ext.latestDiv.reportDate ? ("分红 " + ext.latestDiv.reportDate.slice(0, 7)) : "最新分红";
        var yldHint = "";
        if (isNum(ext.ttmDivPerShare) && ext.ttmDivPerShare > 0 && !ext.ttmHasBonusShare && isNum(lastClose) && lastClose > 0) {
          yldHint = "近12月股息率 " + (ext.ttmDivPerShare / lastClose * 100).toFixed(2) + "%";
        } else if (ext.latestDiv.exDate) {
          yldHint = "除权 " + ext.latestDiv.exDate;
        } else if (ext.latestDiv.progress) {
          yldHint = ext.latestDiv.progress;
        }
        divValHtml = '<div class="sc-snap-val num" title="' + esc(ext.latestDiv.fullProfile) + '">' + esc(ext.latestDiv.profile) + '</div>' +
          '<div class="sc-snap-hint muted num">' + esc(yldHint || "税前方案") + '</div>';
      } else {
        divValHtml = '<div class="sc-snap-val muted">暂无分红</div><div class="sc-snap-hint muted">近期无现金派息</div>';
      }
    } else if (isExtLoading) {
      divValHtml = '<div class="sc-snap-val muted">加载中…</div><div class="sc-snap-hint muted">东方财富数据中心</div>';
    } else {
      divValHtml = '<div class="sc-snap-val muted">加载失败</div><div class="sc-snap-hint"><button type="button" class="sc-mini-link" data-sc-cn-retry="1" data-sc-sym="' + esc(sym) + '">重试</button></div>';
    }

    // 2c. Top5 持仓占比（默认前五大股东，支持一键切换前五大流通股东）
    var holdBucket = ext && ext.status === "ok" ? (hMode === "free" ? ext.freeHolders : ext.holders) : null;
    var holdValHtml = "";
    if (ext && ext.status === "ok") {
      if (holdBucket && isNum(holdBucket.top5Sum)) {
        holdValHtml = '<div class="sc-snap-val num">' + esc(holdBucket.top5Sum.toFixed(2)) + '%</div>' +
          '<div class="sc-snap-hint muted num">' + esc(holdBucket.endDate ? ("截至 " + holdBucket.endDate) : (hMode === "free" ? "流通股口径" : "总股本口径")) + '</div>';
      } else {
        holdValHtml = '<div class="sc-snap-val muted">暂无披露</div><div class="sc-snap-hint muted">' + (hMode === "free" ? "流通股口径" : "总股本口径") + '</div>';
      }
    } else if (isExtLoading) {
      holdValHtml = '<div class="sc-snap-val muted">加载中…</div><div class="sc-snap-hint muted">' + (hMode === "free" ? "流通股口径" : "总股本口径") + '</div>';
    } else {
      holdValHtml = '<div class="sc-snap-val muted">加载失败</div><div class="sc-snap-hint"><button type="button" class="sc-mini-link" data-sc-cn-retry="1" data-sc-sym="' + esc(sym) + '">重试</button></div>';
    }

    var snapHtml =
      '<div class="sc-cn-snap" data-sc-stop="1">' +
        '<div class="sc-snap-cell">' +
          '<div class="sc-snap-hd"><span class="sc-snap-lbl">最新利润率</span><span class="sc-snap-tag">' + esc(marginSub) + '</span></div>' +
          marginValHtml +
        '</div>' +
        '<div class="sc-snap-cell">' +
          '<div class="sc-snap-hd"><span class="sc-snap-lbl">' + esc(divSub) + '</span></div>' +
          divValHtml +
        '</div>' +
        '<div class="sc-snap-cell sc-snap-hold">' +
          '<div class="sc-snap-hd">' +
            '<span class="sc-snap-lbl">Top5 持仓</span>' +
            '<span class="sc-mini-seg" role="group" aria-label="切换前五大股东口径">' +
              '<button type="button" class="sc-mini-seg-btn' + (hMode === "all" ? " is-active" : "") + '" data-sc-hmode="all" data-sc-sym="' + esc(sym) + '" aria-pressed="' + (hMode === "all") + '">总股</button>' +
              '<button type="button" class="sc-mini-seg-btn' + (hMode === "free" ? " is-active" : "") + '" data-sc-hmode="free" data-sc-sym="' + esc(sym) + '" aria-pressed="' + (hMode === "free") + '">流通</button>' +
            '</span>' +
          '</div>' +
          holdValHtml +
        '</div>' +
      '</div>';

    // 3. 卡片内快捷切换条（K线 / Top5股东明细 / 分红记录）
    var quickBarHtml =
      '<div class="sc-cn-tools" data-sc-stop="1">' +
        '<button type="button" class="sc-tool-btn' + (activePanel === "kline" ? " is-active" : "") + '" data-sc-panel="kline" data-sc-sym="' + esc(sym) + '" aria-expanded="' + (activePanel === "kline") + '">6M/12M K线</button>' +
        '<button type="button" class="sc-tool-btn' + (activePanel === "holders" ? " is-active" : "") + '" data-sc-panel="holders" data-sc-sym="' + esc(sym) + '" aria-expanded="' + (activePanel === "holders") + '">Top5 股东明细</button>' +
        '<button type="button" class="sc-tool-btn' + (activePanel === "div" ? " is-active" : "") + '" data-sc-panel="div" data-sc-sym="' + esc(sym) + '" aria-expanded="' + (activePanel === "div") + '">分红记录</button>' +
        (isExtErr ? '<button type="button" class="sc-tool-btn" data-sc-cn-retry="1" data-sc-sym="' + esc(sym) + '">重试实时数据</button>' : "") +
      '</div>';

    var subPanelHtml = "";
    if (activePanel === "kline") subPanelHtml = renderCnMiniKline(ext, kRange, sym);
    else if (activePanel === "holders") subPanelHtml = renderCnHoldersPanel(ext, hMode, sym);
    else if (activePanel === "div") subPanelHtml = renderCnDivPanel(ext, sym);

    var cnHref = cninfoUrl(code);
    var emHref = eastmoneyUrl(sym, exCode);

    var metricsHtml = "";
    if (expanded && fin) {
      var items = [
        ["营业收入(年报)", fmtCny(fin.rev, false)],
        ["营收同比(年报)", fmtPct(fin.revYoY, true)],
        ["归母净利润(年报)", fmtCny(fin.ni, true)],
        ["扣非净利润(年报)", fmtCny(fin.deductNi, true)],
        ["销售毛利率(年报)", isFinCo ? "—" : fmtPct(fin.gm, false)],
        ["归母净利率(年报)", fmtPct(fin.nm, false)],
        ["资本开支", fmtCny(fin.capex, false)],
        ["货币资金", fmtCny(fin.cash, false)],
        ["总资产", fmtCny(fin.assets, false)],
        ["总负债", fmtCny(fin.liab, false)],
        ["资产负债率", fmtPct(fin.dta, false)],
        ["财年截止", fin.end || fin.period || "—"]
      ];
      if (ext && ext.status === "ok" && (isNum(ext.latestGm) || isNum(ext.latestNm))) {
        var lp = ext.latestPeriod || "最新季报";
        items.unshift(
          ["销售净利率(" + lp + ")", fmtPct(ext.latestNm, false)],
          ["销售毛利率(" + lp + ")", isFinCo ? "—" : fmtPct(ext.latestGm, false)]
        );
      }
      metricsHtml = '<div class="sc-metrics">' + items.map(function (kv) {
        return '<div class="sc-m"><div class="sc-m-k">' + esc(kv[0]) + '</div><div class="sc-m-v num">' + esc(kv[1]) + '</div></div>';
      }).join("") + '</div>';
    }

    var riskLinkHtml = expanded
      ? '<div class="sc-risk-link" data-sc-stop="1">' +
          '<a href="' + esc(safeUrl(cnHref)) + '" target="_blank" rel="noopener noreferrer">查看巨潮资讯官方年报与公告 ↗</a>' +
          ' · <a href="' + esc(safeUrl(emHref)) + '" target="_blank" rel="noopener noreferrer">东方财富个股行情 ↗</a>' +
        '</div>'
      : "";

    var srcExtra = ext && ext.status === "ok" && ext.latestPeriod ? (" · 季报/股东/分红：" + ext.latestPeriod + "（东方财富 F10）") : "";

    return '<article class="sc-card' + (expanded ? " is-expanded" : "") + '" data-sc-open="' + esc(sym) + '">' +
      '<div class="sc-card-hd">' +
        '<div class="sc-card-id">' +
          '<div class="sc-card-title-row">' +
            '<span class="sc-sym">' + esc(code) + '</span>' +
            '<span class="sc-ex">' + esc(exText) + '</span>' +
            '<span class="sc-cik muted">' + esc(sym) + '</span>' +
          '</div>' +
          '<div class="sc-name">' + esc(titleMain) + '</div>' +
        '</div>' +
        '<button type="button" class="sc-del" data-sc-del="' + esc(sym) + '" data-sc-stop="1" aria-label="删除 ' + esc(titleMain) + ' 卡片" title="删除卡片（可随时重新添加）">×</button>' +
      '</div>' +

      '<div class="sc-biz-wrap">' +
        '<div class="sc-biz' + (expanded ? " is-full" : "") + '">' +
          '<span class="sc-biz-lbl">核心业务</span>' +
          '<span class="sc-biz-val">' + bizParts.join(" ") + '</span>' +
        '</div>' +
        bizChipsHtml +
      '</div>' +

      '<div class="sc-cf-box">' +
        cfBadgeHtml("经营现金流 OCF", fin ? fin.ocf : null, "暂无年报披露", "CNY") +
        cfBadgeHtml("自由现金流 FCF", fin ? fin.fcf : null, fin && isNum(fin.ocf) ? "暂缺资本开支数据" : "暂无年报披露", "CNY") +
      '</div>' +

      snapHtml +

      '<div class="sc-dims">' +
        renderDimRow("pos", "优势", analysis.strengths, expanded) +
        renderDimRow("neg", "不足", analysis.weaknesses, expanded) +
        renderDimRow("risk", "风险", analysis.risks, expanded) +
      '</div>' +

      quickBarHtml +
      subPanelHtml +
      metricsHtml +
      riskLinkHtml +

      '<div class="sc-card-ft">' +
        '<button type="button" class="sc-toggle" data-sc-toggle="' + esc(sym) + '" data-sc-stop="1" aria-expanded="' + expanded + '">' +
          (expanded ? "收起详细指标 ▴" : "展开详细指标与完整分析 ▾") +
        '</button>' +
        '<button type="button" class="sc-open-hint" data-sc-open="' + esc(sym) + '" aria-label="查看 ' + esc(titleMain) + ' 详情">看详情 →</button>' +
      '</div>' +

      '<div class="sc-src" data-sc-stop="1">' +
        '<span>口径：' + esc(periodText + srcExtra) + ' · 来源：东方财富/腾讯证券</span>' +
        '<a href="' + esc(safeUrl(cnHref)) + '" target="_blank" rel="noopener noreferrer">巨潮资讯公告 ↗</a>' +
      '</div>' +
    '</article>';
  }

  function renderUsHoldersPanel(ext, mode, sym) {
    var m = mode === "major" ? "major" : "inst";
    var toggleHtml =
      '<div class="sc-seg" role="group" aria-label="美股前五大持仓口径">' +
        '<button type="button" class="sc-seg-btn' + (m === "inst" ? " is-active" : "") + '" data-sc-hmode="inst" data-sc-sym="' + esc(sym) + '" aria-pressed="' + (m === "inst") + '">13F 机构</button>' +
        '<button type="button" class="sc-seg-btn' + (m === "major" ? " is-active" : "") + '" data-sc-hmode="major" data-sc-sym="' + esc(sym) + '" aria-pressed="' + (m === "major") + '">主要股东</button>' +
      '</div>';

    if (!ext || ext.status === "loading") {
      return '<div class="sc-subpanel" data-sc-stop="1">' +
        '<div class="sc-sub-hd"><span class="sc-sub-title">Top5 持仓明细</span>' + toggleHtml + '</div>' +
        '<div class="sc-sub-empty muted">正在从东方财富美股 F10 获取最新持仓明细…</div>' +
      '</div>';
    }
    var bucket = m === "major" ? ext.majorHolders : ext.instHolders;
    var items = (bucket && bucket.items) || [];
    var endDate = (bucket && bucket.endDate) || "";
    var titleText = (m === "major" ? "前五大主要股东（DEF 14A）" : "前五大机构（SEC 13F）") +
      (bucket && isNum(bucket.top5Sum) ? " · 合计 " + bucket.top5Sum.toFixed(2) + "%" : "") +
      (endDate ? "（截至 " + endDate + "）" : "");

    if (!items.length) {
      return '<div class="sc-subpanel" data-sc-stop="1">' +
        '<div class="sc-sub-hd"><span class="sc-sub-title">' + esc(titleText) + '</span>' + toggleHtml + '</div>' +
        '<div class="sc-sub-empty muted">暂无该口径持仓披露（可切换另一口径查看）</div>' +
      '</div>';
    }

    var rowsHtml = items.map(function (h) {
      var w = Math.max(2, Math.min(100, h.ratio));
      var labelName = h.name + (h.tag ? " (" + h.tag + ")" : "");
      return '<div class="sc-h-row">' +
        '<span class="sc-h-rk">' + esc(h.rank) + '</span>' +
        '<span class="sc-h-nm" title="' + esc(labelName) + '">' + esc(labelName) + '</span>' +
        '<span class="sc-h-bar"><i style="width:' + w.toFixed(1) + '%"></i></span>' +
        '<span class="sc-h-pct num">' + esc(h.ratio.toFixed(2)) + '%</span>' +
      '</div>';
    }).join("");

    return '<div class="sc-subpanel" data-sc-stop="1">' +
      '<div class="sc-sub-hd"><span class="sc-sub-title">' + esc(titleText) + '</span>' + toggleHtml + '</div>' +
      '<div class="sc-h-list">' + rowsHtml + '</div>' +
    '</div>';
  }

  function renderUsDivPanel(ext, sym) {
    if (!ext || ext.status === "loading") {
      return '<div class="sc-subpanel" data-sc-stop="1">' +
        '<div class="sc-sub-hd"><span class="sc-sub-title">分红派息记录</span></div>' +
        '<div class="sc-sub-empty muted">正在从东方财富美股 F10 获取分红记录…</div>' +
      '</div>';
    }
    var list = (ext && ext.divHistory) || [];
    if (!list.length) {
      return '<div class="sc-subpanel" data-sc-stop="1">' +
        '<div class="sc-sub-hd"><span class="sc-sub-title">分红派息记录</span></div>' +
        '<div class="sc-sub-empty muted">暂无历史现金分红记录 ' +
          (ext.status === "err" ? '<button type="button" class="sc-mini-link" data-sc-cn-retry="1" data-sc-sym="' + esc(sym) + '">重试</button>' : "") +
        '</div>' +
      '</div>';
    }
    var ttmText = "";
    if (!ext.divPaused && isNum(ext.dpsTtm) && ext.dpsTtm > 0) {
      ttmText = "近12月每股派息 $" + ext.dpsTtm.toFixed(2) + (isNum(ext.divRate) ? " · TTM 股息率 " + ext.divRate.toFixed(2) + "%" : "");
    } else if (ext.divPaused && ext.latestDiv) {
      ttmText = "最近一次现金派息距今已超 1 年（" + (ext.latestDiv.exDate || "—") + "），当前处于暂停分红状态";
    }
    var rowsHtml = list.map(function (d) {
      return '<div class="sc-div-row">' +
        '<span class="sc-div-rd num">' + esc(d.exDate || "—") + '</span>' +
        '<span class="sc-div-pf" title="' + esc(d.fullProfile) + '">' + esc(d.profile) + '</span>' +
        '<span class="sc-div-ex muted">' + esc(d.period || "现金分红") + '</span>' +
      '</div>';
    }).join("");
    return '<div class="sc-subpanel" data-sc-stop="1">' +
      '<div class="sc-sub-hd"><span class="sc-sub-title">近 ' + list.length + ' 期现金分红（东方财富美股 F10）</span></div>' +
      (ttmText ? '<div class="sc-div-ttm muted num">' + esc(ttmText) + '</div>' : "") +
      '<div class="sc-div-list">' + rowsHtml + '</div>' +
    '</div>';
  }

  function renderHkHoldersPanel(ext, mode, sym) {
    var m = mode === "all" ? "all" : "direct";
    var toggleHtml =
      '<div class="sc-seg" role="group" aria-label="港股前五大股东口径">' +
        '<button type="button" class="sc-seg-btn' + (m === "direct" ? " is-active" : "") + '" data-sc-hmode="direct" data-sc-sym="' + esc(sym) + '" aria-pressed="' + (m === "direct") + '">直接持股</button>' +
        '<button type="button" class="sc-seg-btn' + (m === "all" ? " is-active" : "") + '" data-sc-hmode="all" data-sc-sym="' + esc(sym) + '" aria-pressed="' + (m === "all") + '">全部披露</button>' +
      '</div>';

    if (!ext || ext.status === "loading") {
      return '<div class="sc-subpanel" data-sc-stop="1">' +
        '<div class="sc-sub-hd"><span class="sc-sub-title">Top5 持仓明细</span>' + toggleHtml + '</div>' +
        '<div class="sc-sub-empty muted">正在从东方财富港股 F10 获取主要股东持股明细…</div>' +
      '</div>';
    }
    var bucket = m === "all" ? ext.allHolders : ext.directHolders;
    var items = (bucket && bucket.items) || [];
    var endDate = (bucket && bucket.endDate) || "";
    var titleText = (m === "all" ? "主要权益披露前五（含间接控股）" : "直接持股前五（已去重间接关联）") +
      (bucket && isNum(bucket.top5Sum) ? " · 合计 " + bucket.top5Sum.toFixed(2) + "%" : "") +
      (endDate ? "（截至 " + endDate + "）" : "");

    if (!items.length) {
      return '<div class="sc-subpanel" data-sc-stop="1">' +
        '<div class="sc-sub-hd"><span class="sc-sub-title">' + esc(titleText) + '</span>' + toggleHtml + '</div>' +
        '<div class="sc-sub-empty muted">暂无该口径股东持股披露</div>' +
      '</div>';
    }

    var rowsHtml = items.map(function (h) {
      var w = Math.max(2, Math.min(100, h.ratio));
      var labelName = h.name + (h.tag ? " (" + h.tag + ")" : "");
      return '<div class="sc-h-row">' +
        '<span class="sc-h-rk">' + esc(h.rank) + '</span>' +
        '<span class="sc-h-nm" title="' + esc(labelName) + '">' + esc(labelName) + '</span>' +
        '<span class="sc-h-bar"><i style="width:' + w.toFixed(1) + '%"></i></span>' +
        '<span class="sc-h-pct num">' + esc(h.ratio.toFixed(2)) + '%</span>' +
      '</div>';
    }).join("");

    return '<div class="sc-subpanel" data-sc-stop="1">' +
      '<div class="sc-sub-hd"><span class="sc-sub-title">' + esc(titleText) + '</span>' + toggleHtml + '</div>' +
      '<div class="sc-h-list">' + rowsHtml + '</div>' +
    '</div>';
  }

  function renderHkDivPanel(ext, fin, sym) {
    if (!ext || ext.status === "loading") {
      return '<div class="sc-subpanel" data-sc-stop="1">' +
        '<div class="sc-sub-hd"><span class="sc-sub-title">分红派息记录</span></div>' +
        '<div class="sc-sub-empty muted">正在从东方财富港股 F10 获取分红记录…</div>' +
      '</div>';
    }
    var list = (ext && ext.divHistory) || [];
    if (!list.length) {
      return '<div class="sc-subpanel" data-sc-stop="1">' +
        '<div class="sc-sub-hd"><span class="sc-sub-title">分红派息记录</span></div>' +
        '<div class="sc-sub-empty muted">近期暂无已公告的现金分红记录 ' +
          (ext.status === "err" ? '<button type="button" class="sc-mini-link" data-sc-cn-retry="1" data-sc-sym="' + esc(sym) + '">重试</button>' : "") +
        '</div>' +
      '</div>';
    }
    var dps = isNum(ext.dpsHkd) ? ext.dpsHkd : (fin && isNum(fin.dpsHkd) ? fin.dpsHkd : null);
    var dr = isNum(ext.divRate) ? ext.divRate : (fin && isNum(fin.divRate) ? fin.divRate : null);
    var ttmText = "";
    if (!ext.divPaused && (isNum(dps) || isNum(dr))) {
      var parts = [];
      if (isNum(dps)) parts.push("年度每股派息 HK$" + dps.toFixed(2));
      if (isNum(dr)) parts.push("股息率 " + dr.toFixed(2) + "%");
      ttmText = parts.join(" · ");
    } else if (ext.divPaused && ext.latestDiv) {
      ttmText = "最近一次现金派息距今已超 1 年（" + (ext.latestDiv.exDate || "—") + "），当前可能暂停分红";
    }
    var rowsHtml = list.map(function (d) {
      return '<div class="sc-div-row">' +
        '<span class="sc-div-rd num">' + esc(d.period || d.exDate || "—") + '</span>' +
        '<span class="sc-div-pf" title="' + esc(d.fullProfile) + '">' + esc(d.profile) + '</span>' +
        '<span class="sc-div-ex muted num">' + esc(d.exDate ? ("除权 " + d.exDate) : (d.progress || "待除权")) + '</span>' +
      '</div>';
    }).join("");
    return '<div class="sc-subpanel" data-sc-stop="1">' +
      '<div class="sc-sub-hd"><span class="sc-sub-title">近 ' + list.length + ' 期现金分红（东方财富港股 F10）</span></div>' +
      (ttmText ? '<div class="sc-div-ttm muted num">' + esc(ttmText) + '</div>' : "") +
      '<div class="sc-div-list">' + rowsHtml + '</div>' +
    '</div>';
  }

  function renderHkCard(sym) {
    var item = store.hkBySym[sym] || { sym: sym, code: hkCode5Of(sym), code4: hkCode4Of(sym), zh: "", en: "", ex: "HKEX" };
    var fin = getFin(sym);
    var ext = store.hkExt[sym] || null;
    var note = getConfigNote(sym);
    var expanded = !!ui.expandedCards[sym];
    var hMode = ui.hkHolderMode[sym] === "all" ? "all" : "direct";
    var activePanel = ui.hkPanel[sym] || "";
    var kRange = ui.hkKlineRange[sym] === "12M" ? "12M" : "6M";
    var analysis = analyzeHkCompany(fin);

    var code5 = (fin && fin.code) || item.code || hkCode5Of(sym);
    var titleMain = item.zh || item.en || sym;
    var titleSub = item.zh && item.en ? item.en : "";
    var periodText = formatPeriodText(fin, "HK") + " · 金额按报告期折算 CNY";

    // 1. 核心业务（所属行业 + 官方主营业务简述 + 产品构成前 3 占比）
    var bizParts = [];
    if (note) bizParts.push('<strong>' + esc(note) + '</strong><span class="muted">（看板摘要）</span>');
    var indText = (ext && ext.status === "ok" && ext.industry) || (fin && fin.ind) || "";
    if (indText) bizParts.push('<span class="sc-ind-tag">' + esc(indText) + '</span>');
    if (ext && ext.status === "ok" && ext.mainBiz) {
      bizParts.push('<span>' + esc(ext.mainBiz) + '</span>');
    } else if (ext && ext.status === "loading") {
      bizParts.push('<span class="muted">正在加载主营业务与收入构成…</span>');
    } else if (!indText) {
      bizParts.push('<span class="muted">暂无行业与主营披露</span>');
    }
    var bizChipsHtml = "";
    if (ext && ext.status === "ok" && ext.bizItems && ext.bizItems.length) {
      bizChipsHtml = '<div class="sc-biz-chips">' +
        ext.bizItems.map(function (b) {
          return '<span class="sc-biz-chip">' + esc(b.name) + ' <b class="num">' + esc(b.ratio.toFixed(1)) + '%</b></span>';
        }).join("") +
        (ext.bizDate ? '<span class="sc-biz-dt muted">(' + esc(ext.bizDate) + ')</span>' : "") +
      '</div>';
    }

    // 2. 最新利润率 / 分红 / Top5 持仓 主视图摘要条
    var isExtLoading = !ext || ext.status === "loading";
    var isExtErr = ext && ext.status === "err";
    var isFinCo = isHkFinancialCompany(fin);

    var marginSub = "最新财报";
    var marginValHtml = "";
    if (ext && ext.status === "ok" && (isNum(ext.latestGm) || isNum(ext.latestNm))) {
      marginSub = ext.latestPeriod || (ext.latestDate ? ("截至 " + ext.latestDate.slice(0, 7)) : "最新财报");
      var gmStr = !isFinCo && isNum(ext.latestGm) ? fmtPct(ext.latestGm, false) : "—";
      var nmStr = isNum(ext.latestNm) ? fmtPct(ext.latestNm, false) : "—";
      marginValHtml = '<div class="sc-snap-val num">毛利 ' + esc(gmStr) + ' / 净利 ' + esc(nmStr) + '</div>' +
        '<div class="sc-snap-hint muted num">' + esc(ext.latestDate ? ("报告期 " + ext.latestDate) : "港股 F10 口径") + '</div>';
    } else if (isExtLoading) {
      marginValHtml = '<div class="sc-snap-val muted">加载中…</div>' +
        (fin ? '<div class="sc-snap-hint muted num">年报 毛 ' + esc(fmtPct(fin.gm, false)) + ' / 净 ' + esc(fmtPct(fin.nm, false)) + '</div>' : "");
    } else {
      marginSub = (fin && fin.period) || "年报";
      marginValHtml = '<div class="sc-snap-val num">毛利 ' + esc(fin ? fmtPct(fin.gm, false) : "—") + ' / 净利 ' + esc(fin ? fmtPct(fin.nm, false) : "—") + '</div>' +
        '<div class="sc-snap-hint muted">年报口径</div>';
    }

    var divSub = "最新分红";
    var divValHtml = "";
    var effDps = (ext && ext.status === "ok" && isNum(ext.dpsHkd)) ? ext.dpsHkd : (fin && isNum(fin.dpsHkd) ? fin.dpsHkd : null);
    var effRate = (ext && ext.status === "ok" && isNum(ext.divRate)) ? ext.divRate : (fin && isNum(fin.divRate) ? fin.divRate : null);
    if (ext && ext.status === "ok") {
      if (ext.latestDiv) {
        if (ext.divPaused) {
          divSub = "分红状态";
          divValHtml = '<div class="sc-snap-val muted">暂停分红</div>' +
            '<div class="sc-snap-hint muted num">末次 ' + esc(ext.latestDiv.exDate || "—") + '</div>';
        } else {
          divSub = ext.latestDiv.period || (ext.latestDiv.exDate ? ("除权 " + ext.latestDiv.exDate.slice(0, 7)) : "最新分红");
          var yldHint = isNum(effRate)
            ? ("股息率 " + effRate.toFixed(2) + "%" + (isNum(effDps) ? " · 年派 HK$" + effDps.toFixed(2) : ""))
            : (ext.latestDiv.exDate ? ("除权 " + ext.latestDiv.exDate) : (ext.latestDiv.progress || "现金派息"));
          divValHtml = '<div class="sc-snap-val num" title="' + esc(ext.latestDiv.fullProfile) + '">' + esc(ext.latestDiv.profile) + '</div>' +
            '<div class="sc-snap-hint muted num">' + esc(yldHint) + '</div>';
        }
      } else if (isNum(effDps) && effDps > 0) {
        divValHtml = '<div class="sc-snap-val num">年派 HK$' + esc(effDps.toFixed(2)) + '</div>' +
          '<div class="sc-snap-hint muted num">' + esc(isNum(effRate) ? ("股息率 " + effRate.toFixed(2) + "%") : "港股 F10 口径") + '</div>';
      } else {
        divValHtml = '<div class="sc-snap-val muted">暂无分红</div><div class="sc-snap-hint muted">近期无现金派息</div>';
      }
    } else if (isExtLoading) {
      divValHtml = isNum(effDps)
        ? '<div class="sc-snap-val num">年派 HK$' + esc(effDps.toFixed(2)) + '</div><div class="sc-snap-hint muted">明细加载中…</div>'
        : '<div class="sc-snap-val muted">加载中…</div><div class="sc-snap-hint muted">东方财富港股 F10</div>';
    } else {
      divValHtml = '<div class="sc-snap-val muted">加载失败</div><div class="sc-snap-hint"><button type="button" class="sc-mini-link" data-sc-cn-retry="1" data-sc-sym="' + esc(sym) + '">重试</button></div>';
    }

    var holdBucket = ext && ext.status === "ok" ? (hMode === "all" ? ext.allHolders : ext.directHolders) : null;
    var holdValHtml = "";
    if (ext && ext.status === "ok") {
      if (holdBucket && isNum(holdBucket.top5Sum)) {
        holdValHtml = '<div class="sc-snap-val num">' + esc(holdBucket.top5Sum.toFixed(2)) + '%</div>' +
          '<div class="sc-snap-hint muted num">' + esc(holdBucket.endDate ? ("截至 " + holdBucket.endDate) : (hMode === "all" ? "全部权益披露" : "直接持股去重")) + '</div>';
      } else {
        holdValHtml = '<div class="sc-snap-val muted">暂无披露</div><div class="sc-snap-hint muted">' + (hMode === "all" ? "全部权益披露" : "直接持股口径") + '</div>';
      }
    } else if (isExtLoading) {
      holdValHtml = '<div class="sc-snap-val muted">加载中…</div><div class="sc-snap-hint muted">' + (hMode === "all" ? "全部权益披露" : "直接持股口径") + '</div>';
    } else {
      holdValHtml = '<div class="sc-snap-val muted">加载失败</div><div class="sc-snap-hint"><button type="button" class="sc-mini-link" data-sc-cn-retry="1" data-sc-sym="' + esc(sym) + '">重试</button></div>';
    }

    var snapHtml =
      '<div class="sc-cn-snap" data-sc-stop="1">' +
        '<div class="sc-snap-cell">' +
          '<div class="sc-snap-hd"><span class="sc-snap-lbl">最新利润率</span><span class="sc-snap-tag">' + esc(marginSub) + '</span></div>' +
          marginValHtml +
        '</div>' +
        '<div class="sc-snap-cell">' +
          '<div class="sc-snap-hd"><span class="sc-snap-lbl">' + esc(divSub) + '</span></div>' +
          divValHtml +
        '</div>' +
        '<div class="sc-snap-cell sc-snap-hold">' +
          '<div class="sc-snap-hd">' +
            '<span class="sc-snap-lbl">Top5 持仓</span>' +
            '<span class="sc-mini-seg" role="group" aria-label="切换港股前五大股东口径">' +
              '<button type="button" class="sc-mini-seg-btn' + (hMode === "direct" ? " is-active" : "") + '" data-sc-hmode="direct" data-sc-sym="' + esc(sym) + '" aria-pressed="' + (hMode === "direct") + '">直接</button>' +
              '<button type="button" class="sc-mini-seg-btn' + (hMode === "all" ? " is-active" : "") + '" data-sc-hmode="all" data-sc-sym="' + esc(sym) + '" aria-pressed="' + (hMode === "all") + '">全部</button>' +
            '</span>' +
          '</div>' +
          holdValHtml +
        '</div>' +
      '</div>';

    var quickBarHtml =
      '<div class="sc-cn-tools" data-sc-stop="1">' +
        '<button type="button" class="sc-tool-btn' + (activePanel === "kline" ? " is-active" : "") + '" data-sc-panel="kline" data-sc-sym="' + esc(sym) + '" aria-expanded="' + (activePanel === "kline") + '">6M/12M K线</button>' +
        '<button type="button" class="sc-tool-btn' + (activePanel === "holders" ? " is-active" : "") + '" data-sc-panel="holders" data-sc-sym="' + esc(sym) + '" aria-expanded="' + (activePanel === "holders") + '">Top5 股东明细</button>' +
        '<button type="button" class="sc-tool-btn' + (activePanel === "div" ? " is-active" : "") + '" data-sc-panel="div" data-sc-sym="' + esc(sym) + '" aria-expanded="' + (activePanel === "div") + '">分红记录</button>' +
        (isExtErr ? '<button type="button" class="sc-tool-btn" data-sc-cn-retry="1" data-sc-sym="' + esc(sym) + '">重试实时数据</button>' : "") +
      '</div>';

    var subPanelHtml = "";
    if (activePanel === "kline") subPanelHtml = renderCnMiniKline(ext, kRange, sym, "HKD");
    else if (activePanel === "holders") subPanelHtml = renderHkHoldersPanel(ext, hMode, sym);
    else if (activePanel === "div") subPanelHtml = renderHkDivPanel(ext, fin, sym);

    var hkexHref = hkexNewsUrl();
    var emHref = hkEastmoneyUrl(sym);

    var metricsHtml = "";
    if (expanded && fin) {
      var items = [
        ["营业收入(CNY折算)", fmtCny(fin.rev, false)],
        ["营收同比(年报)", fmtPct(fin.revYoY, true)],
        ["归母净利润(CNY)", fmtCny(fin.ni, true)],
        ["毛利率(年报)", fmtPct(fin.gm, false)],
        ["净利率(年报)", fmtPct(fin.nm, false)],
        ["ROE(年报)", fmtPct(fin.roe, false)],
        [fin.capexPartial ? "资本开支(仅无形资产)" : "资本开支(CNY)", fmtCny(fin.capex, false)],
        ["期末现金(CNY)", fmtCny(fin.cash, false)],
        ["总资产(CNY)", fmtCny(fin.assets, false)],
        ["总负债(CNY)", fmtCny(fin.liab, false)],
        ["资产负债率", fmtPct(fin.dta, false)],
        ["财年截止", fin.end || fin.period || "—"]
      ];
      if (ext && ext.status === "ok" && (isNum(ext.latestGm) || isNum(ext.latestNm))) {
        var lp = ext.latestPeriod || "最新财报";
        items.unshift(
          ["净利率(" + lp + ")", fmtPct(ext.latestNm, false)],
          ["毛利率(" + lp + ")", isFinCo ? "—" : fmtPct(ext.latestGm, false)]
        );
      }
      metricsHtml = '<div class="sc-metrics">' + items.map(function (kv) {
        return '<div class="sc-m"><div class="sc-m-k">' + esc(kv[0]) + '</div><div class="sc-m-v num">' + esc(kv[1]) + '</div></div>';
      }).join("") + '</div>';
    }

    var riskLinkHtml = expanded
      ? '<div class="sc-risk-link" data-sc-stop="1">' +
          '<a href="' + esc(safeUrl(hkexHref)) + '" target="_blank" rel="noopener noreferrer">查看港交所披露易官方年报与公告 ↗</a>' +
          ' · <a href="' + esc(safeUrl(emHref)) + '" target="_blank" rel="noopener noreferrer">东方财富港股行情 ↗</a>' +
        '</div>'
      : "";

    var srcExtra = ext && ext.status === "ok" && ext.latestPeriod ? (" · 最新指标/股东/分红：" + ext.latestPeriod + "（东方财富港股 F10）") : "";

    return '<article class="sc-card' + (expanded ? " is-expanded" : "") + '" data-sc-open="' + esc(sym) + '">' +
      '<div class="sc-card-hd">' +
        '<div class="sc-card-id">' +
          '<div class="sc-card-title-row">' +
            '<span class="sc-sym">' + esc(code5) + '</span>' +
            '<span class="sc-ex">港交所</span>' +
            '<span class="sc-cik muted">' + esc(sym) + '</span>' +
          '</div>' +
          '<div class="sc-name">' + esc(titleMain) + (titleSub ? ' <span class="sc-name-en">' + esc(titleSub) + '</span>' : '') + '</div>' +
        '</div>' +
        '<button type="button" class="sc-del" data-sc-del="' + esc(sym) + '" data-sc-stop="1" aria-label="删除 ' + esc(titleMain) + ' 卡片" title="删除卡片（可随时重新添加）">×</button>' +
      '</div>' +

      '<div class="sc-biz-wrap">' +
        '<div class="sc-biz' + (expanded ? " is-full" : "") + '">' +
          '<span class="sc-biz-lbl">核心业务</span>' +
          '<span class="sc-biz-val">' + bizParts.join(" ") + '</span>' +
        '</div>' +
        bizChipsHtml +
      '</div>' +

      '<div class="sc-cf-box">' +
        cfBadgeHtml("经营现金流 OCF", fin ? fin.ocf : null, "暂无年报披露", "CNY") +
        cfBadgeHtml("自由现金流 FCF", fin ? fin.fcf : null, fin && fin.capexPartial ? "未单列固定资产开支" : (fin && isNum(fin.ocf) ? "暂缺资本开支数据" : "暂无年报披露"), "CNY") +
      '</div>' +

      snapHtml +

      '<div class="sc-dims">' +
        renderDimRow("pos", "优势", analysis.strengths, expanded) +
        renderDimRow("neg", "不足", analysis.weaknesses, expanded) +
        renderDimRow("risk", "风险", analysis.risks, expanded) +
      '</div>' +

      quickBarHtml +
      subPanelHtml +
      metricsHtml +
      riskLinkHtml +

      '<div class="sc-card-ft">' +
        '<button type="button" class="sc-toggle" data-sc-toggle="' + esc(sym) + '" data-sc-stop="1" aria-expanded="' + expanded + '">' +
          (expanded ? "收起详细指标 ▴" : "展开详细指标与完整分析 ▾") +
        '</button>' +
        '<button type="button" class="sc-open-hint" data-sc-open="' + esc(sym) + '" aria-label="查看 ' + esc(titleMain) + ' 详情">看详情 →</button>' +
      '</div>' +

      '<div class="sc-src" data-sc-stop="1">' +
        '<span>口径：' + esc(periodText + srcExtra) + ' · 来源：东方财富港股 F10 / 腾讯证券</span>' +
        '<a href="' + esc(safeUrl(hkexHref)) + '" target="_blank" rel="noopener noreferrer">港交所披露易 ↗</a>' +
      '</div>' +
    '</article>';
  }

  function renderCard(sym) {
    if (isCnSym(sym)) return renderCnCard(sym);
    if (isHkSym(sym)) return renderHkCard(sym);

    var item = store.usBySym[sym] || { sym: sym, zh: "", en: "", ex: "" };
    var fin = getFin(sym);
    var cik = lookupCik(sym);
    var sub = cik ? store.subs[cik] : null;
    var ext = store.usExt[sym] || null;
    var note = getConfigNote(sym);
    var expanded = !!ui.expandedCards[sym];
    var hMode = ui.usHolderMode[sym] === "major" ? "major" : "inst";
    var activePanel = ui.usPanel[sym] || "";
    var kRange = ui.usKlineRange[sym] === "12M" ? "12M" : "6M";
    var analysis = analyzeCompany(fin, sub);

    var titleMain = item.zh || (sub && sub.entityName) || item.en || sym;
    var titleSub = item.zh && (item.en || (sub && sub.entityName)) ? (item.en || sub.entityName) : "";
    var ex = (fin && fin.ex) || item.ex || "US";
    var periodText = formatPeriodText(fin, false) + (fin && fin.bsEnd && fin.end && fin.bsEnd !== fin.end ? " · 资产负债表截至 " + fin.bsEnd : "");

    // 1. 核心业务（中文行业 + 主营简述 + 主营产品构成前 3 占比；保留 SEC SIC 回退与核验）
    var bizParts = [];
    if (note) bizParts.push('<strong>' + esc(note) + '</strong><span class="muted">（看板摘要）</span>');
    if (ext && ext.status === "ok" && ext.industry) {
      bizParts.push('<span class="sc-ind-tag">' + esc(ext.industry) + '</span>');
    } else if (sub && sub.status === "ok" && sub.sicDesc) {
      bizParts.push('<span class="sc-ind-tag">' + esc(sub.sicDesc) + '</span>');
    }
    if (ext && ext.status === "ok" && ext.mainBiz) {
      bizParts.push('<span>' + esc(ext.mainBiz) + '</span>');
      if (sub && sub.status === "ok" && sub.sic) {
        bizParts.push('<span class="muted">（SEC SIC ' + esc(sub.sic) + '）</span>');
      }
    } else if (sub && sub.status === "ok" && sub.sicDesc) {
      bizParts.push('<span>' + esc(sub.sicDesc) + (sub.sic ? ' <span class="muted">（SEC SIC ' + esc(sub.sic) + '）</span>' : "") + '</span>');
    } else if ((ext && ext.status === "loading") || (sub && sub.status === "loading")) {
      bizParts.push('<span class="muted">正在加载主营业务、产品构成与 SEC 行业分类…</span>');
    } else {
      var why = !cik ? "未找到 SEC CIK" : "直连接口暂不可用";
      bizParts.push('<span class="muted">暂无详细主营披露（' + esc(why) + '）' +
        (cik ? ' <a href="' + esc(cikUrl(cik)) + '" target="_blank" rel="noopener noreferrer">在 SEC EDGAR 查看 ↗</a>' : "") + '</span>');
    }
    var bizChipsHtml = "";
    if (ext && ext.status === "ok" && ext.bizItems && ext.bizItems.length) {
      bizChipsHtml = '<div class="sc-biz-chips">' +
        ext.bizItems.map(function (b) {
          return '<span class="sc-biz-chip">' + esc(b.name) + ' <b class="num">' + esc(b.ratio.toFixed(1)) + '%</b></span>';
        }).join("") +
        (ext.bizDate ? '<span class="sc-biz-dt muted">(' + esc(ext.bizDate) + ')</span>' : "") +
      '</div>';
    }

    // 2. 最新利润率 / 分红 / Top5 持仓 主视图摘要条
    var isExtLoading = !ext || ext.status === "loading";
    var isExtErr = ext && ext.status === "err";

    // 2a. 最新利润率（优先最新季报/年报 RPT_USF10_DATA_MAININDICATOR，缺失回退 SEC 年报）
    var marginSub = "最新财报";
    var marginValHtml = "";
    if (ext && ext.status === "ok" && (isNum(ext.latestGm) || isNum(ext.latestNm))) {
      marginSub = ext.latestDate ? ("截至 " + ext.latestDate.slice(0, 7)) : "最新财报";
      marginValHtml = '<div class="sc-snap-val num">毛利 ' + esc(fmtPct(ext.latestGm, false)) + ' / 净利 ' + esc(fmtPct(ext.latestNm, false)) + '</div>' +
        '<div class="sc-snap-hint muted num">' + esc(ext.latestDate ? ("报告期 " + ext.latestDate) : "最新财报口径") + '</div>';
    } else if (isExtLoading) {
      marginValHtml = '<div class="sc-snap-val muted">加载中…</div>' +
        (fin ? '<div class="sc-snap-hint muted num">年报 毛 ' + esc(fmtPct(fin.gm, false)) + ' / 净 ' + esc(fmtPct(fin.nm, false)) + '</div>' : "");
    } else {
      marginSub = (fin && fin.period) || "年报";
      marginValHtml = '<div class="sc-snap-val num">毛利 ' + esc(fin ? fmtPct(fin.gm, false) : "—") + ' / 净利 ' + esc(fin ? fmtPct(fin.nm, false) : "—") + '</div>' +
        '<div class="sc-snap-hint muted">SEC 年报口径</div>';
    }

    // 2b. 分红（最新方案 + TTM 股息率；停派超 1 年明确标注）
    var divSub = "最新分红";
    var divValHtml = "";
    if (ext && ext.status === "ok") {
      if (ext.latestDiv) {
        if (ext.divPaused) {
          divSub = "分红状态";
          divValHtml = '<div class="sc-snap-val muted">暂停分红</div>' +
            '<div class="sc-snap-hint muted num">末次 ' + esc(ext.latestDiv.exDate || "—") + '</div>';
        } else {
          divSub = ext.latestDiv.exDate ? ("除息 " + ext.latestDiv.exDate.slice(0, 7)) : "最新分红";
          var yldHint = isNum(ext.divRate)
            ? ("TTM 股息率 " + ext.divRate.toFixed(2) + "%")
            : (isNum(ext.dpsTtm) ? ("近12月 $" + ext.dpsTtm.toFixed(2)) : (ext.latestDiv.exDate ? "除息 " + ext.latestDiv.exDate : "季度派息"));
          divValHtml = '<div class="sc-snap-val num" title="' + esc(ext.latestDiv.fullProfile) + '">' + esc(ext.latestDiv.profile) + '</div>' +
            '<div class="sc-snap-hint muted num">' + esc(yldHint) + '</div>';
        }
      } else {
        divValHtml = '<div class="sc-snap-val muted">暂无分红</div><div class="sc-snap-hint muted">无现金派息</div>';
      }
    } else if (isExtLoading) {
      divValHtml = '<div class="sc-snap-val muted">加载中…</div><div class="sc-snap-hint muted">东方财富美股 F10</div>';
    } else {
      divValHtml = '<div class="sc-snap-val muted">加载失败</div><div class="sc-snap-hint"><button type="button" class="sc-mini-link" data-sc-cn-retry="1" data-sc-sym="' + esc(sym) + '">重试</button></div>';
    }

    // 2c. Top5 持仓占比（默认 SEC 13F 机构，可一键切换 DEF 14A 主要股东）
    var holdBucket = ext && ext.status === "ok" ? (hMode === "major" ? ext.majorHolders : ext.instHolders) : null;
    var holdValHtml = "";
    if (ext && ext.status === "ok") {
      if (holdBucket && isNum(holdBucket.top5Sum)) {
        holdValHtml = '<div class="sc-snap-val num">' + esc(holdBucket.top5Sum.toFixed(2)) + '%</div>' +
          '<div class="sc-snap-hint muted num">' + esc(holdBucket.endDate ? ("截至 " + holdBucket.endDate) : (hMode === "major" ? "DEF 14A 股东" : "SEC 13F 机构")) + '</div>';
      } else {
        holdValHtml = '<div class="sc-snap-val muted">暂无披露</div><div class="sc-snap-hint muted">' + (hMode === "major" ? "DEF 14A 股东" : "SEC 13F 机构") + '</div>';
      }
    } else if (isExtLoading) {
      holdValHtml = '<div class="sc-snap-val muted">加载中…</div><div class="sc-snap-hint muted">' + (hMode === "major" ? "DEF 14A 股东" : "SEC 13F 机构") + '</div>';
    } else {
      holdValHtml = '<div class="sc-snap-val muted">加载失败</div><div class="sc-snap-hint"><button type="button" class="sc-mini-link" data-sc-cn-retry="1" data-sc-sym="' + esc(sym) + '">重试</button></div>';
    }

    var snapHtml =
      '<div class="sc-cn-snap" data-sc-stop="1">' +
        '<div class="sc-snap-cell">' +
          '<div class="sc-snap-hd"><span class="sc-snap-lbl">最新利润率</span><span class="sc-snap-tag">' + esc(marginSub) + '</span></div>' +
          marginValHtml +
        '</div>' +
        '<div class="sc-snap-cell">' +
          '<div class="sc-snap-hd"><span class="sc-snap-lbl">' + esc(divSub) + '</span></div>' +
          divValHtml +
        '</div>' +
        '<div class="sc-snap-cell sc-snap-hold">' +
          '<div class="sc-snap-hd">' +
            '<span class="sc-snap-lbl">Top5 持仓</span>' +
            '<span class="sc-mini-seg" role="group" aria-label="切换美股前五大持仓口径">' +
              '<button type="button" class="sc-mini-seg-btn' + (hMode === "inst" ? " is-active" : "") + '" data-sc-hmode="inst" data-sc-sym="' + esc(sym) + '" aria-pressed="' + (hMode === "inst") + '">机构</button>' +
              '<button type="button" class="sc-mini-seg-btn' + (hMode === "major" ? " is-active" : "") + '" data-sc-hmode="major" data-sc-sym="' + esc(sym) + '" aria-pressed="' + (hMode === "major") + '">股东</button>' +
            '</span>' +
          '</div>' +
          holdValHtml +
        '</div>' +
      '</div>';

    // 3. 卡片内快捷切换条（6M/12M K线 / Top5 持仓明细 / 分红记录）
    var quickBarHtml =
      '<div class="sc-cn-tools" data-sc-stop="1">' +
        '<button type="button" class="sc-tool-btn' + (activePanel === "kline" ? " is-active" : "") + '" data-sc-panel="kline" data-sc-sym="' + esc(sym) + '" aria-expanded="' + (activePanel === "kline") + '">6M/12M K线</button>' +
        '<button type="button" class="sc-tool-btn' + (activePanel === "holders" ? " is-active" : "") + '" data-sc-panel="holders" data-sc-sym="' + esc(sym) + '" aria-expanded="' + (activePanel === "holders") + '">Top5 持仓明细</button>' +
        '<button type="button" class="sc-tool-btn' + (activePanel === "div" ? " is-active" : "") + '" data-sc-panel="div" data-sc-sym="' + esc(sym) + '" aria-expanded="' + (activePanel === "div") + '">分红记录</button>' +
        (isExtErr ? '<button type="button" class="sc-tool-btn" data-sc-cn-retry="1" data-sc-sym="' + esc(sym) + '">重试实时数据</button>' : "") +
      '</div>';

    var subPanelHtml = "";
    if (activePanel === "kline") subPanelHtml = renderCnMiniKline(ext, kRange, sym, "USD");
    else if (activePanel === "holders") subPanelHtml = renderUsHoldersPanel(ext, hMode, sym);
    else if (activePanel === "div") subPanelHtml = renderUsDivPanel(ext, sym);

    var cur = (fin && fin.cur) || "USD";
    var secHref = (sub && sub.url10k) ? sub.url10k : cikUrl(cik);
    var secLinkText = (sub && sub.url10k)
      ? ("SEC 官方 " + (sub.form10k || "10-K") + (sub.filingDate10k ? "（" + sub.filingDate10k + "）" : "") + " ↗")
      : (cik ? ("SEC EDGAR（CIK " + cik + "）↗") : "SEC EDGAR 检索 ↗");

    var metricsHtml = "";
    if (expanded && fin) {
      var items = [
        ["营业收入(年报)", fmtAmt(fin.rev, false, cur)],
        ["营收同比(年报)", fmtPct(fin.revYoY, true)],
        ["归母净利润(年报)", fmtAmt(fin.ni, true, cur)],
        ["毛利率(年报)", fmtPct(fin.gm, false)],
        ["净利率(年报)", fmtPct(fin.nm, false)],
        ["资本开支", fmtAmt(fin.capex, false, cur)],
        ["现金及等价物", fmtAmt(fin.cash, false, cur)],
        ["总资产", fmtAmt(fin.assets, false, cur)],
        ["总负债", fmtAmt(fin.liab, false, cur)],
        ["资产负债率", fmtPct(fin.dta, false)],
        ["研发费用", fmtAmt(fin.rd, false, cur)],
        ["财年截止", fin.end || fin.period || "—"]
      ];
      if (ext && ext.status === "ok" && (isNum(ext.latestGm) || isNum(ext.latestNm))) {
        var lp = ext.latestDate || "最新财报";
        items.unshift(
          ["净利率(" + lp + ")", fmtPct(ext.latestNm, false)],
          ["毛利率(" + lp + ")", fmtPct(ext.latestGm, false)]
        );
      }
      metricsHtml = '<div class="sc-metrics">' + items.map(function (kv) {
        return '<div class="sc-m"><div class="sc-m-k">' + esc(kv[0]) + '</div><div class="sc-m-v num">' + esc(kv[1]) + '</div></div>';
      }).join("") + '</div>';
    }

    var riskLinkHtml = expanded
      ? '<div class="sc-risk-link" data-sc-stop="1"><a href="' + esc(safeUrl(secHref)) + '" target="_blank" rel="noopener noreferrer">查看 ' + esc(secLinkText) + '（含 Item 1A 官方风险因素）</a></div>'
      : "";

    var srcExtra = ext && ext.status === "ok" && ext.latestDate ? (" · 季报/分红/持仓：" + ext.latestDate + "（东方财富 F10）") : "";

    return '<article class="sc-card' + (expanded ? " is-expanded" : "") + '" data-sc-open="' + esc(sym) + '">' +
      '<div class="sc-card-hd">' +
        '<div class="sc-card-id">' +
          '<div class="sc-card-title-row">' +
            '<span class="sc-sym">' + esc(sym) + '</span>' +
            '<span class="sc-ex">' + esc(ex) + '</span>' +
            (cik ? '<span class="sc-cik muted">CIK ' + esc(cik) + '</span>' : '') +
          '</div>' +
          '<div class="sc-name">' + esc(titleMain) + (titleSub ? ' <span class="sc-name-en">' + esc(titleSub) + '</span>' : '') + '</div>' +
        '</div>' +
        '<button type="button" class="sc-del" data-sc-del="' + esc(sym) + '" data-sc-stop="1" aria-label="删除 ' + esc(sym) + ' 卡片" title="删除卡片（可随时重新添加）">×</button>' +
      '</div>' +

      '<div class="sc-biz-wrap">' +
        '<div class="sc-biz' + (expanded ? " is-full" : "") + '">' +
          '<span class="sc-biz-lbl">核心业务</span>' +
          '<span class="sc-biz-val">' + bizParts.join(" ") + '</span>' +
        '</div>' +
        bizChipsHtml +
      '</div>' +

      '<div class="sc-cf-box">' +
        cfBadgeHtml("经营现金流 OCF", fin ? fin.ocf : null, "暂无 SEC XBRL 披露", cur) +
        cfBadgeHtml("自由现金流 FCF", fin ? fin.fcf : null, fin && isNum(fin.ocf) ? "暂缺资本开支数据" : "暂无 SEC XBRL 披露", cur) +
      '</div>' +

      snapHtml +

      '<div class="sc-dims">' +
        renderDimRow("pos", "优势", analysis.strengths, expanded) +
        renderDimRow("neg", "不足", analysis.weaknesses, expanded) +
        renderDimRow("risk", "风险", analysis.risks, expanded) +
      '</div>' +

      quickBarHtml +
      subPanelHtml +
      metricsHtml +
      riskLinkHtml +

      '<div class="sc-card-ft">' +
        '<button type="button" class="sc-toggle" data-sc-toggle="' + esc(sym) + '" data-sc-stop="1" aria-expanded="' + expanded + '">' +
          (expanded ? "收起详细指标 ▴" : "展开详细指标与完整分析 ▾") +
        '</button>' +
        '<button type="button" class="sc-open-hint" data-sc-open="' + esc(sym) + '" aria-label="查看 ' + esc(sym) + ' 详情">看详情 →</button>' +
      '</div>' +

      '<div class="sc-src" data-sc-stop="1">' +
        '<span>口径：' + esc(periodText + srcExtra) + ' · 来源：SEC EDGAR / 东方财富 / 腾讯证券</span>' +
        '<a href="' + esc(safeUrl(secHref)) + '" target="_blank" rel="noopener noreferrer">' + esc(secLinkText) + '</a>' +
      '</div>' +
    '</article>';
  }

  function renderSearchDrop() {
    if (!ui.searchOpen || !ui.query.trim()) return "";
    var isCn = isCnMarket();
    var isHk = isHkMarket();
    var matches = searchUniverse(ui.query);
    if (!matches.length) {
      var emptyMsg = isCn
        ? ('未在全 A 股 ' + store.cnList.length.toLocaleString("en-US") + ' 家公司中找到匹配标的，请尝试输入 6 位代码、中文简称或拼音首字母（如 600519、茅台、300750、宁德时代）。')
        : isHk
        ? ('未在全港股 ' + store.hkList.length.toLocaleString("en-US") + ' 家公司中找到匹配标的，请尝试输入代码或名称（如 0700、腾讯、9988、阿里巴巴、0388）。')
        : ('未在全美股 ' + store.usList.length.toLocaleString("en-US") + ' 家公司中找到匹配标的，请尝试输入美股代码（如 MSFT、RIVN、PLTR）。');
      return '<div class="sc-drop"><div class="sc-drop-empty muted">' + emptyMsg + '</div></div>';
    }
    return '<div class="sc-drop">' + matches.map(function (it) {
      var fin = isCn ? store.cnFinBySym[it.sym] : isHk ? store.hkFinBySym[it.sym] : store.finBySym[it.sym];
      var added = hasCard(it.sym);
      var cfPreview = fin && isNum(fin.ocf)
        ? ('<span class="sc-drop-cf ' + (fin.ocf > 0 ? "up" : fin.ocf < 0 ? "down" : "muted") + '">OCF ' + esc((isCn || isHk) ? fmtCny(fin.ocf, true) : fmtUsd(fin.ocf, true)) + '</span>')
        : ('<span class="sc-drop-cf muted">' + ((isCn || isHk) ? "无年报索引" : "无 XBRL 索引") + '</span>');
      var dispSym = isCn ? (it.code || cnCodeOf(it.sym)) : isHk ? (it.code || hkCode5Of(it.sym)) : it.sym;
      var dispEx = isCn ? cnExLabel(it.ex, it.sym) : isHk ? "港交所" : it.ex;
      var dispName = isCn
        ? (it.zh + (fin && fin.ind ? " · " + fin.ind : ""))
        : isHk
        ? ((it.zh || it.en) + (fin && fin.ind ? " · " + fin.ind : (it.zh && it.en ? " · " + it.en : "")))
        : ((it.zh || it.en) + (it.zh && it.en ? " · " + it.en : ""));
      return '<div class="sc-drop-item">' +
        '<div class="sc-drop-info">' +
          '<span class="sc-sym">' + esc(dispSym) + '</span>' +
          '<span class="sc-ex">' + esc(dispEx) + '</span>' +
          '<span class="sc-drop-name">' + esc(dispName) + '</span>' +
          cfPreview +
        '</div>' +
        (added
          ? '<span class="sc-added-tag">✓ 已在看板</span>'
          : '<button type="button" class="btn sc-add-btn" data-sc-add="' + esc(it.sym) + '">+ 添加卡片</button>') +
      '</div>';
    }).join("") + '</div>';
  }

  function renderFilterResults(rows) {
    var isCn = isCnMarket();
    var isHk = isHkMarket();
    var total = rows.length;
    var uniCount = isCn
      ? ((store.cnMeta && store.cnMeta.universeCnCount) || store.cnList.length)
      : isHk
      ? ((store.hkMeta && store.hkMeta.universeHkCount) || store.hkList.length)
      : ((store.meta && store.meta.universeUsCount) || store.usList.length);
    var covered = isCn
      ? (store.cnCounts ? store.cnCounts.covered : (store.cnMeta ? store.cnMeta.coveredCount : 0))
      : isHk
      ? (store.hkCounts ? store.hkCounts.covered : (store.hkMeta ? store.hkMeta.coveredCount : 0))
      : (store.dedupCounts ? store.dedupCounts.covered : (store.meta ? store.meta.coveredCount : 0));

    var summaryText = isCn
      ? ('符合条件 <strong>' + total.toLocaleString("en-US") + '</strong> 家 A 股' +
          '<span class="muted">（全 A 股 ' + (uniCount ? uniCount.toLocaleString("en-US") : "—") + ' 家，其中 ' + (covered ? covered.toLocaleString("en-US") : "—") + ' 家含经审计年报）</span>')
      : isHk
      ? ('符合条件 <strong>' + total.toLocaleString("en-US") + '</strong> 家港股' +
          '<span class="muted">（全港股 ' + (uniCount ? uniCount.toLocaleString("en-US") : "—") + ' 家，其中 ' + (covered ? covered.toLocaleString("en-US") : "—") + ' 家含港股 F10 年报，金额折算 CNY）</span>')
      : ('符合条件 <strong>' + total.toLocaleString("en-US") + '</strong> 家美股' +
          '<span class="muted">（全美股 ' + (uniCount ? uniCount.toLocaleString("en-US") : "—") + ' 家，其中 ' + (covered ? covered.toLocaleString("en-US") : "—") + ' 家含 SEC 官方财报）</span>');

    var header = '<div class="sc-res-bar">' +
      '<div class="sc-res-summary">' + summaryText + '</div>' +
      '<div class="sc-res-actions">' +
        (total > 0 ? '<button type="button" class="btn" data-sc-batch="6">+ 批量添加前 6 家</button>' : '') +
        '<button type="button" class="btn" data-sc-res-toggle="1" aria-expanded="' + ui.resultsOpen + '">' + (ui.resultsOpen ? "收起筛选列表 ▴" : "展开筛选列表 ▾") + '</button>' +
      '</div>' +
    '</div>';

    if (!ui.resultsOpen) return '<div class="sc-res-wrap">' + header + '</div>';
    if (!total) {
      return '<div class="sc-res-wrap">' + header + '<p class="muted" style="margin:10px 0 0">当前筛选条件下暂无匹配公司，请放宽筛选条件。</p></div>';
    }
    var slice = rows.slice(0, ui.resultsLimit);
    var listHtml = '<div class="sc-res-list">' + slice.map(function (r) {
      var it = isCn ? (store.cnBySym[r.sym] || {}) : isHk ? (store.hkBySym[r.sym] || {}) : (store.usBySym[r.sym] || {});
      var added = hasCard(r.sym);
      var dispSym = isCn ? (r.code || cnCodeOf(r.sym)) : isHk ? (r.code || hkCode5Of(r.sym)) : r.sym;
      var dispEx = isCn ? cnExLabel(r.ex, r.sym) : isHk ? "港交所" : r.ex;
      var dispName = (isCn || isHk)
        ? ((it.zh || it.en || r.sym) + (r.ind ? " · " + r.ind : ""))
        : (it.zh || it.en || r.sym);
      var fmt = (isCn || isHk) ? fmtCny : fmtUsd;
      var rowFin = isRowFinancial(r, isCn, isHk);
      var extraNums = [];
      if (!rowFin && isNum(r.gm)) extraNums.push('<span class="sc-res-tag">毛利 ' + esc(fmtPct(r.gm, false)) + '</span>');
      if (isNum(r.nm)) extraNums.push('<span class="sc-res-tag">净利 ' + esc(fmtPct(r.nm, false)) + '</span>');
      if (isHk && isNum(r.roe)) extraNums.push('<span class="sc-res-tag">ROE ' + esc(fmtPct(r.roe, false)) + '</span>');
      if (isHk && isNum(r.divRate) && r.divRate > 0) extraNums.push('<span class="sc-res-tag">股息 ' + esc(r.divRate.toFixed(2)) + '%</span>');
      if (!rowFin && isNum(r.dta)) extraNums.push('<span class="sc-res-tag">负债 ' + esc(fmtPct(r.dta, false)) + '</span>');
      if (ui.sortBy === "yoy_desc" && isNum(r.revYoY)) {
        extraNums.unshift('<span class="sc-res-tag ' + (r.revYoY > 0 ? "up" : r.revYoY < 0 ? "down" : "") + '">同比 ' + esc(fmtPct(r.revYoY, true)) + '</span>');
      }
      return '<div class="sc-res-row">' +
        '<div class="sc-res-main">' +
          '<span class="sc-sym">' + esc(dispSym) + '</span>' +
          '<span class="sc-ex">' + esc(dispEx) + '</span>' +
          '<span class="sc-res-name">' + esc(dispName) + '</span>' +
        '</div>' +
        '<div class="sc-res-nums num">' +
          '<span class="' + (isNum(r.ocf) ? (r.ocf > 0 ? "up" : r.ocf < 0 ? "down" : "") : "muted") + '">OCF ' + esc(fmt(r.ocf, true)) + '</span>' +
          '<span class="' + (isNum(r.fcf) ? (r.fcf > 0 ? "up" : r.fcf < 0 ? "down" : "") : "muted") + '">FCF ' + esc(fmt(r.fcf, true)) + '</span>' +
          '<span class="muted">营收 ' + esc(fmt(r.rev, false)) + '</span>' +
          extraNums.join("") +
        '</div>' +
        '<div class="sc-res-act">' +
          (added
            ? '<span class="sc-added-tag">✓ 已添加</span>'
            : '<button type="button" class="btn sc-add-btn" data-sc-add="' + esc(r.sym) + '">+ 添加卡片</button>') +
        '</div>' +
      '</div>';
    }).join("") + '</div>';

    var moreBtn = total > ui.resultsLimit
      ? '<div class="sc-res-more"><button type="button" class="btn" data-sc-more="1">显示更多（已显示 ' + slice.length + ' / ' + total.toLocaleString("en-US") + '）</button></div>'
      : "";

    return '<div class="sc-res-wrap">' + header + listHtml + moreBtn + '</div>';
  }

  function renderMarketSwitcher() {
    var usCnt = (store.meta && store.meta.universeUsCount) || store.usList.length || 0;
    var cnCnt = (store.cnMeta && store.cnMeta.universeCnCount) || store.cnList.length || 0;
    var hkCnt = (store.hkMeta && store.hkMeta.universeHkCount) || store.hkList.length || 0;
    return '<div class="sc-mkt-tabs" role="tablist" aria-label="选择筛选市场">' +
      '<button type="button" class="sc-mkt-tab' + (ui.market === "US" ? " is-active" : "") + '" role="tab" aria-selected="' + (ui.market === "US") + '" data-sc-market="US">美股' + (usCnt ? '<span class="sc-mkt-cnt">' + usCnt.toLocaleString("en-US") + '</span>' : '') + '</button>' +
      '<button type="button" class="sc-mkt-tab' + (ui.market === "CN" ? " is-active" : "") + '" role="tab" aria-selected="' + (ui.market === "CN") + '" data-sc-market="CN">A股' + (cnCnt ? '<span class="sc-mkt-cnt">' + cnCnt.toLocaleString("en-US") + '</span>' : '') + '</button>' +
      '<button type="button" class="sc-mkt-tab' + (ui.market === "HK" ? " is-active" : "") + '" role="tab" aria-selected="' + (ui.market === "HK") + '" data-sc-market="HK">港股' + (hkCnt ? '<span class="sc-mkt-cnt">' + hkCnt.toLocaleString("en-US") + '</span>' : '') + '</button>' +
    '</div>';
  }

  function renderHtml() {
    var isCn = isCnMarket();
    var isHk = isHkMarket();
    var err = isCn ? store.cnError : isHk ? store.hkError : store.error;
    var loaded = isCn ? store.cnLoaded : isHk ? store.hkLoaded : store.loaded;
    var mktTitle = isCn ? "A股公司筛选" : isHk ? "港股公司筛选" : "美股公司筛选";

    if (err) {
      return '<div class="section-head sc-head">' +
          '<h2 class="stock-title">' + mktTitle + '</h2>' +
          renderMarketSwitcher() +
        '</div>' +
        '<div class="card"><div class="card-body"><p class="down">公司筛选数据加载失败：' + esc(err) + '</p>' +
        '<button type="button" class="btn" data-sc-retry="1">重试加载</button></div></div>';
    }
    if (!loaded) {
      var loadingSub = isCn
        ? '覆盖全 A 股 · 沪深北经审计年报'
        : isHk
        ? '覆盖全港股 · 港交所经审计年报'
        : '覆盖全美股 · SEC EDGAR 官方财报';
      var loadingBody = isCn
        ? "正在加载全 A 股名单与沪深北年报现金流/财务索引…"
        : isHk
        ? "正在加载全港股名单与港交所年报现金流/财务索引…"
        : "正在加载全美股名单与 SEC EDGAR 官方现金流/财务索引…";
      return '<div class="section-head sc-head">' +
          '<h2 class="stock-title">' + mktTitle + ' <span class="n">' + loadingSub + '</span></h2>' +
          renderMarketSwitcher() +
        '</div>' +
        '<div class="card"><div class="card-body"><p class="muted">' + loadingBody + '</p></div></div>';
    }

    var cards = loadCards();
    var rows = filteredRows();
    var m = isCn ? (store.cnMeta || {}) : isHk ? (store.hkMeta || {}) : (store.meta || {});
    var dc = isCn ? (store.cnCounts || {}) : isHk ? (store.hkCounts || {}) : (store.dedupCounts || {});
    var uniCount = isCn
      ? (m.universeCnCount || store.cnList.length)
      : isHk
      ? (m.universeHkCount || store.hkList.length)
      : (m.universeUsCount || store.usList.length);

    var cfPills = [
      ["all", "全部"],
      ["ocf_pos", "经营现金流为正 (" + (dc.ocfPos != null ? dc.ocfPos : (m.ocfPositiveCount || 0)) + ")"],
      ["ocf_neg", "经营现金流为负 (" + (dc.ocfNeg != null ? dc.ocfNeg : (m.ocfNegativeCount || 0)) + ")"],
      ["fcf_pos", "自由现金流为正 (" + (dc.fcfPos != null ? dc.fcfPos : (m.fcfPositiveCount || 0)) + ")"],
      ["fcf_neg", "自由现金流为负 (" + (dc.fcfNeg != null ? dc.fcfNeg : (m.fcfNegativeCount || 0)) + ")"]
    ];

    var exLabel = isHk ? "企业类型" : "交易所";
    var exOptions = isCn
      ? [["all", "全部"], ["SSE", "上交所"], ["SZSE", "深交所"], ["BSE", "北交所"]]
      : isHk
      ? [["all", "全部"], ["non_fin", "非金融企业"], ["fin", "银行 / 保险 / 金融"]]
      : [["all", "全部"], ["NASDAQ", "NASDAQ"], ["NYSE", "NYSE"], ["AMEX", "AMEX"]];

    var profOptions = (isCn || isHk)
      ? [["all", "全部"], ["ni_pos", "归母净利为正"], ["ni_neg", "归母净利亏损"], ["rev_up", "营收正增长"]]
      : [["all", "全部"], ["ni_pos", "净利润为正"], ["ni_neg", "净利润亏损"], ["rev_up", "营收正增长"]];

    var qualOptions = [
      ["all", "不限"],
      ["gm_35", "毛利率 ≥ 35%"],
      ["nm_15", "净利率 ≥ 15%"],
      ["dta_50", "负债率 ≤ 50%"]
    ];
    if (isHk) {
      qualOptions.push(["roe_15", "ROE ≥ 15%"], ["div_3", "股息率 ≥ 3%"]);
    }

    var indOptionsHtml = "";
    if (isCn || isHk) {
      var indList = industryOptionsFor(isCn ? store.cnFinRows : store.hkFinRows);
      if (indList.length) {
        indOptionsHtml =
          '<div class="sc-adv-group">' +
            '<span class="sc-adv-lbl">所属行业</span>' +
            '<select class="sc-select sc-ind-select" data-sc-ind="1" aria-label="按行业筛选">' +
              '<option value="all"' + (ui.indFilter === "all" ? " selected" : "") + '>全部行业（' + indList.length + '）</option>' +
              indList.map(function (it) {
                return '<option value="' + esc(it.name) + '"' + (ui.indFilter === it.name ? " selected" : "") + '>' + esc(it.name) + ' (' + it.count + ')</option>';
              }).join("") +
            '</select>' +
          '</div>';
      }
    }

    var advHtml = ui.advOpen ? (
      '<div class="sc-adv-panel">' +
        '<div class="sc-adv-group">' +
          '<span class="sc-adv-lbl">' + exLabel + '</span>' +
          '<div class="sc-pills" role="group" aria-label="按' + exLabel + '筛选">' +
            exOptions.map(function (p) {
              var on = ui.exFilter === p[0];
              return '<button type="button" class="btn' + (on ? " is-active" : "") + '" data-sc-ex="' + p[0] + '" aria-pressed="' + on + '">' + p[1] + '</button>';
            }).join("") +
          '</div>' +
        '</div>' +
        '<div class="sc-adv-group">' +
          '<span class="sc-adv-lbl">盈利与成长</span>' +
          '<div class="sc-pills" role="group" aria-label="按盈利与成长筛选">' +
            profOptions.map(function (p) {
              var on = ui.profFilter === p[0];
              return '<button type="button" class="btn' + (on ? " is-active" : "") + '" data-sc-prof="' + p[0] + '" aria-pressed="' + on + '">' + p[1] + '</button>';
            }).join("") +
          '</div>' +
        '</div>' +
        '<div class="sc-adv-group">' +
          '<span class="sc-adv-lbl">质量与回报</span>' +
          '<div class="sc-pills" role="group" aria-label="按盈利质量与回报筛选">' +
            qualOptions.map(function (p) {
              var on = ui.qualFilter === p[0];
              return '<button type="button" class="btn' + (on ? " is-active" : "") + '" data-sc-qual="' + p[0] + '" aria-pressed="' + on + '">' + p[1] + '</button>';
            }).join("") +
          '</div>' +
        '</div>' +
        indOptionsHtml +
        '<div class="sc-adv-group">' +
          '<span class="sc-adv-lbl">排序方式</span>' +
          '<select class="sc-select" data-sc-sort="1" aria-label="排序方式">' +
            '<option value="ocf_desc"' + (ui.sortBy === "ocf_desc" ? " selected" : "") + '>经营现金流 高→低</option>' +
            '<option value="ocf_asc"' + (ui.sortBy === "ocf_asc" ? " selected" : "") + '>经营现金流 低→高（负现金流优先）</option>' +
            '<option value="fcf_desc"' + (ui.sortBy === "fcf_desc" ? " selected" : "") + '>自由现金流 高→低</option>' +
            '<option value="fcf_asc"' + (ui.sortBy === "fcf_asc" ? " selected" : "") + '>自由现金流 低→高（负现金流优先）</option>' +
            '<option value="rev_desc"' + (ui.sortBy === "rev_desc" ? " selected" : "") + '>营业收入 高→低</option>' +
            '<option value="yoy_desc"' + (ui.sortBy === "yoy_desc" ? " selected" : "") + '>营收同比增速 高→低</option>' +
            '<option value="gm_desc"' + (ui.sortBy === "gm_desc" ? " selected" : "") + '>毛利率 高→低（非金融）</option>' +
            '<option value="nm_desc"' + (ui.sortBy === "nm_desc" ? " selected" : "") + '>净利率 高→低</option>' +
            '<option value="dta_asc"' + (ui.sortBy === "dta_asc" ? " selected" : "") + '>资产负债率 低→高（非金融）</option>' +
            (isHk ? '<option value="roe_desc"' + (ui.sortBy === "roe_desc" ? " selected" : "") + '>ROE 高→低</option>' : "") +
            (isHk ? '<option value="div_desc"' + (ui.sortBy === "div_desc" ? " selected" : "") + '>股息率 高→低</option>' : "") +
          '</select>' +
        '</div>' +
      '</div>'
    ) : "";

    var boardHtml = cards.length
      ? ('<div class="sc-grid">' + cards.map(renderCard).join("") + '</div>')
      : ('<div class="sc-empty card"><div class="card-body">' +
          '<p style="margin:0 0 8px"><strong>当前看板暂无公司卡片</strong></p>' +
          '<p class="muted" style="margin:0 0 12px">' +
            (isCn
              ? '你可以在上方搜索全 A 股任意代码/名称添加卡片，或从现金流筛选结果中批量加入（已删除的公司随时可重新添加）。'
              : isHk
              ? '你可以在上方搜索全港股任意代码/名称添加卡片，或从现金流筛选结果中批量加入（已删除的公司随时可重新添加）。'
              : '你可以在上方搜索全美股任意代码/名称添加卡片，或从现金流筛选结果中批量加入（已删除的公司随时可重新添加）。') +
          '</p>' +
          '<button type="button" class="btn" data-sc-reset-default="1">' +
            (isCn
              ? "恢复默认 5 家（贵州茅台 / 宁德时代 / 比亚迪 / 招商银行 / 美的集团）"
              : isHk
              ? "恢复默认 5 家（腾讯控股 / 阿里巴巴 / 中国移动 / 香港交易所 / 小米集团）"
              : "恢复默认 5 家（NVDA / INTC / ORCL / TSLA / AAPL）") +
          '</button>' +
        '</div></div>');

    var headSub = isCn
      ? ('覆盖全 A 股 ' + uniCount.toLocaleString("en-US") + ' 家 · 数据源自沪深北经审计年报')
      : isHk
      ? ('覆盖全港股 ' + uniCount.toLocaleString("en-US") + ' 家 · 港交所经审计年报（统一折算 CNY）')
      : ('覆盖全美股 ' + uniCount.toLocaleString("en-US") + ' 家 · 数据源自 SEC EDGAR');

    var searchPlaceholder = isCn
      ? ('搜索全 A 股 ' + uniCount.toLocaleString("en-US") + ' 家公司代码、名称或拼音（如 600519、茅台、300750、宁德时代）并添加卡片…')
      : isHk
      ? ('搜索全港股 ' + uniCount.toLocaleString("en-US") + ' 家公司代码或名称（如 0700、腾讯、9988、阿里巴巴、0388、汇丰）并添加卡片…')
      : ('搜索全美股 ' + uniCount.toLocaleString("en-US") + ' 家公司代码或名称（如 MSFT、RIVN、PLTR、英伟达）并添加卡片…');

    var searchAria = isCn
      ? "搜索全 A 股公司代码或名称并添加卡片"
      : isHk
      ? "搜索全港股公司代码或名称并添加卡片"
      : "搜索全美股公司代码或名称并添加卡片";

    var footnoteHtml = isCn
      ? ('<p class="note sc-footnote">数据来源声明：全 A 股证券名单来自中国证监会指定信息披露平台 <a href="https://www.cninfo.com.cn/" target="_blank" rel="noopener noreferrer">巨潮资讯 ↗</a>（上交所 / 深交所 / 北交所' + (m.universeUpdatedAt ? '，同步于 ' + esc(String(m.universeUpdatedAt).slice(0, 10)) : '') + '）；年报现金流、营收、归母/扣非净利润、资产负债及标准销售毛利率汇编自 <a href="' + esc(safeUrl(m.sourceUrl || "https://data.eastmoney.com/bbsj/")) + '" target="_blank" rel="noopener noreferrer">东方财富数据中心公开财报接口 ↗</a>（' + esc((m.periods || []).join(" / ")) + (m.updatedAt ? '；索引同步于 ' + esc(String(m.updatedAt).replace("T", " ").replace("Z", " UTC")) : '') + '；年报毛利率以营业收入为分母，年报净利率为归母口径）；核心业务与主营构成、最新报告期销售毛利率/销售净利率、分红方案及前五大股东/流通股东持仓占比由浏览器按需直连东方财富数据中心 F10 公开接口获取；6–12 个月前复权日 K 线按需直连腾讯证券公开接口获取。金额口径均为人民币，仅供参考，不构成投资建议。</p>')
      : isHk
      ? ('<p class="note sc-footnote">数据来源声明：全港股名单来自港交所（HKEX' + (m.universeUpdatedAt ? '，同步于 ' + esc(String(m.universeUpdatedAt).slice(0, 10)) : '') + '）；年报现金流、资本开支、营收、归母净利润、利润率、ROE、资产负债与股息率汇编自 <a href="' + esc(safeUrl(m.sourceUrl || "https://emweb.securities.eastmoney.com/PC_HKF10/FinancialAnalysis/index")) + '" target="_blank" rel="noopener noreferrer">东方财富港股 F10 公开接口 ↗</a>（' + esc((m.periods || []).join(" / ")) + (m.updatedAt ? '；索引同步于 ' + esc(String(m.updatedAt).replace("T", " ").replace("Z", " UTC")) : '') + '；财报金额由东方财富按报告期汇率统一折算为人民币 CNY 便于跨财报币种公司横向比较，每股派息与行情报价为港元 HKD；未单列购建固定资产的港股不计算 FCF，并在展开项标注仅含无形资产开支）；核心业务/产品构成、最新报告期利润率、分红记录及前五大主要股东持仓占比（默认按直接持股去重间接控制人重复披露）按需直连东方财富港股 F10 获取；6–12 个月前复权日 K 线按需直连腾讯证券公开接口获取。仅供参考，不构成投资建议。</p>')
      : ('<p class="note sc-footnote">数据来源声明：全美股证券名单来自 NASDAQ Trader（NASDAQ / NYSE / AMEX' + (m.universeUpdatedAt ? '，同步于 ' + esc(String(m.universeUpdatedAt).slice(0, 10)) : '') + '）；年报现金流、营收、归母净利润、毛利、资产负债与研发费用直接提取自美国证监会 <a href="' + esc(safeUrl(m.sourceUrl || "https://www.sec.gov/edgar/sec-api-documentation")) + '" target="_blank" rel="noopener noreferrer">SEC EDGAR 官方 XBRL 接口 ↗</a>（' + esc((m.periods || []).join(" / ")) + (m.updatedAt ? '；索引同步于 ' + esc(String(m.updatedAt).replace("T", " ").replace("Z", " UTC")) : '') + '；缺毛利/负债字段按同财年营收减成本及资产减权益核验兜底）；SIC 分类与 10-K/20-F 原文按需直连 SEC Submissions 接口；核心业务/产品构成、最新报告期利润率、现金分红与 TTM 股息率、前五大 SEC 13F 机构/DEF 14A 主要股东持仓占比由浏览器按需直连东方财富美股 F10 公开接口获取；6–12 个月前复权日 K 线按需直连腾讯证券公开接口获取。金额口径均为美元，仅供参考，不构成投资建议。</p>');

    return '<div class="section-head sc-head">' +
        '<h2 class="stock-title">' + mktTitle + ' <span class="n">' + headSub + '</span></h2>' +
        renderMarketSwitcher() +
      '</div>' +

      '<section class="card sc-panel"><div class="card-body">' +
        '<div class="sc-search-wrap">' +
          '<input id="sc-search-input" class="sc-search-input" type="search" autocomplete="off" spellcheck="false" aria-label="' + searchAria + '" placeholder="' + esc(searchPlaceholder) + '" value="' + esc(ui.query) + '">' +
          renderSearchDrop() +
        '</div>' +

        '<div class="sc-filter-bar">' +
          '<div class="sc-pills sc-cf-pills" role="group" aria-label="按现金流筛选">' +
            cfPills.map(function (p) {
              var on = ui.cfFilter === p[0];
              return '<button type="button" class="btn' + (on ? " is-active" : "") + '" data-sc-cf="' + p[0] + '" aria-pressed="' + on + '">' + p[1] + '</button>';
            }).join("") +
          '</div>' +
          '<button type="button" class="btn sc-adv-btn" data-sc-adv="1" aria-expanded="' + ui.advOpen + '">' + (ui.advOpen ? "收起筛选 ▴" : "高级筛选 ▾") + '</button>' +
        '</div>' +

        advHtml +
        renderFilterResults(rows) +
      '</div></section>' +

      '<div class="sc-board-hd">' +
        '<div class="sc-board-title">已选' + (isCn ? " A 股" : isHk ? "港股" : "美股") + '公司卡片 <span class="muted">（' + cards.length + ' 家 · 点击卡片进入个股详情）</span></div>' +
        '<div class="sc-board-acts">' +
          (cards.length ? '<button type="button" class="btn" data-sc-clear-all="1">清空全部</button>' : '') +
        '</div>' +
      '</div>' +

      boardHtml +
      footnoteHtml;
  }

  // [FIX-H2] 原先 redraw() 与 bindHost() 未校验当前 Tab，在途 SEC 请求返回或事件冒泡会直接覆写其他 Tab 的 #app
  function isScreenerActive() {
    var SD = window.StockDash;
    return !!(SD && SD.state && SD.state.tab === "screener");
  }

  function redraw() {
    if (!ui.host || !isScreenerActive()) return;
    var activeId = document.activeElement && document.activeElement.id;
    var selStart = activeId === "sc-search-input" ? document.activeElement.selectionStart : null;
    ui.host.innerHTML = renderHtml();
    if (activeId === "sc-search-input") {
      var inp = ui.host.querySelector("#sc-search-input");
      if (inp) {
        inp.focus();
        try { if (selStart !== null) inp.setSelectionRange(selStart, selStart); } catch (e) {}
      }
    }
  }

  function switchMarket(nextMarket) {
    var mk = nextMarket === "CN" ? "CN" : nextMarket === "HK" ? "HK" : "US";
    if (ui.market === mk) return;
    ui.market = mk;
    try { localStorage.setItem(LS_MARKET, mk); } catch (e) {}
    ui.query = "";
    ui.searchOpen = false;
    ui.cfFilter = "all";
    ui.exFilter = "all";
    ui.profFilter = "all";
    ui.indFilter = "all";
    ui.qualFilter = "all";
    ui.sortBy = "ocf_desc";
    ui.resultsOpen = false;
    ui.resultsLimit = 12;
    redraw();
    if (mk === "CN") {
      if (!store.cnLoaded && !store.cnLoading) ensureCnData();
      else if (store.cnLoaded) loadCardsFor("CN").forEach(enrichCnCard);
    } else if (mk === "HK") {
      if (!store.hkLoaded && !store.hkLoading) ensureHkData();
      else if (store.hkLoaded) loadCardsFor("HK").forEach(enrichHkCard);
    } else {
      if (!store.loaded && !store.loading) ensureData();
      else if (store.loaded) loadCardsFor("US").forEach(enrichCard);
    }
  }

  function bindHost(host) {
    if (host._scBound) return;
    host._scBound = true;

    var scInputTimer = null;
    var scComposing = false;
    function refreshDrop() {
      var wrap = host.querySelector(".sc-search-wrap");
      if (!wrap) return;
      var old = wrap.querySelector(".sc-drop");
      if (old) old.remove();
      var html = renderSearchDrop();
      if (html) wrap.insertAdjacentHTML("beforeend", html);
    }

    host.addEventListener("compositionstart", function (e) {
      if (e.target && e.target.id === "sc-search-input") scComposing = true;
    });
    host.addEventListener("compositionend", function (e) {
      if (!isScreenerActive()) return;
      if (e.target && e.target.id === "sc-search-input") {
        scComposing = false;
        ui.query = e.target.value;
        ui.searchOpen = true;
        if (scInputTimer) { clearTimeout(scInputTimer); scInputTimer = null; }
        refreshDrop();
      }
    });
    host.addEventListener("input", function (e) {
      if (!isScreenerActive()) return;
      if (e.target && e.target.id === "sc-search-input") {
        ui.query = e.target.value;
        ui.searchOpen = true;
        if (scComposing) return;
        if (scInputTimer) clearTimeout(scInputTimer);
        if (!ui.query.trim()) { scInputTimer = null; refreshDrop(); return; }
        scInputTimer = setTimeout(function () {
          scInputTimer = null;
          if (isScreenerActive()) refreshDrop();
        }, 130);
      }
    });

    host.addEventListener("focusin", function (e) {
      if (!isScreenerActive()) return;
      if (e.target && e.target.id === "sc-search-input" && ui.query.trim()) {
        ui.searchOpen = true;
        var wrap = host.querySelector(".sc-search-wrap");
        if (wrap && !wrap.querySelector(".sc-drop")) {
          var html = renderSearchDrop();
          if (html) wrap.insertAdjacentHTML("beforeend", html);
        }
      }
    });

    host.addEventListener("change", function (e) {
      if (!isScreenerActive()) return;
      var sel = e.target && e.target.closest("[data-sc-sort]");
      if (sel) {
        ui.sortBy = sel.value;
        ui.resultsOpen = true;
        ui.resultsLimit = 12;
        redraw();
        return;
      }
      var indSel = e.target && e.target.closest("[data-sc-ind]");
      if (indSel) {
        ui.indFilter = indSel.value || "all";
        ui.resultsOpen = true;
        ui.resultsLimit = 12;
        redraw();
      }
    });

    host.addEventListener("click", function (e) {
      if (!isScreenerActive()) return;
      var t = e.target;

      var mktBtn = t.closest("[data-sc-market]");
      if (mktBtn) {
        switchMarket(mktBtn.getAttribute("data-sc-market"));
        return;
      }

      var delBtn = t.closest("[data-sc-del]");
      if (delBtn) {
        e.stopPropagation();
        removeCard(delBtn.getAttribute("data-sc-del"));
        return;
      }

      var togBtn = t.closest("[data-sc-toggle]");
      if (togBtn) {
        e.stopPropagation();
        var sym = togBtn.getAttribute("data-sc-toggle");
        ui.expandedCards[sym] = !ui.expandedCards[sym];
        var cardEl = togBtn.closest(".sc-card");
        if (cardEl && cardEl.parentNode) {
          var tmp = document.createElement("div");
          tmp.innerHTML = renderCard(sym);
          if (tmp.firstElementChild) {
            var nextCard = tmp.firstElementChild;
            cardEl.parentNode.replaceChild(nextCard, cardEl);
            var nextTog = nextCard.querySelector ? nextCard.querySelector("[data-sc-toggle]") : null;
            if (nextTog && nextTog.focus) try { nextTog.focus({ preventScroll: true }); } catch (err) {}
            return;
          }
        }
        redraw();
        return;
      }

      var hmodeBtn = t.closest("[data-sc-hmode]");
      if (hmodeBtn) {
        e.stopPropagation();
        var hSym = hmodeBtn.getAttribute("data-sc-sym");
        var rawMode = hmodeBtn.getAttribute("data-sc-hmode");
        if (hSym) {
          if (isCnSym(hSym)) {
            ui.cnHolderMode[hSym] = rawMode === "free" ? "free" : "all";
          } else if (isHkSym(hSym)) {
            ui.hkHolderMode[hSym] = rawMode === "all" ? "all" : "direct";
          } else {
            ui.usHolderMode[hSym] = rawMode === "major" ? "major" : "inst";
          }
          if (!patchCardEl(hSym)) redraw();
        }
        return;
      }

      var panelBtn = t.closest("[data-sc-panel]");
      if (panelBtn) {
        e.stopPropagation();
        var pSym = panelBtn.getAttribute("data-sc-sym");
        var pName = panelBtn.getAttribute("data-sc-panel");
        if (pSym) {
          var nextOpen = false;
          if (isCnSym(pSym)) {
            ui.cnPanel[pSym] = ui.cnPanel[pSym] === pName ? "" : pName;
            nextOpen = ui.cnPanel[pSym] === pName;
            enrichCnCard(pSym);
          } else if (isHkSym(pSym)) {
            ui.hkPanel[pSym] = ui.hkPanel[pSym] === pName ? "" : pName;
            nextOpen = ui.hkPanel[pSym] === pName;
            enrichHkCard(pSym);
          } else {
            ui.usPanel[pSym] = ui.usPanel[pSym] === pName ? "" : pName;
            nextOpen = ui.usPanel[pSym] === pName;
            enrichUsCard(pSym);
          }
          if (nextOpen && pName === "kline") ensureCardKline(pSym);
          if (!patchCardEl(pSym)) redraw();
        }
        return;
      }

      var krangeBtn = t.closest("[data-sc-krange]");
      if (krangeBtn) {
        e.stopPropagation();
        var kSym = krangeBtn.getAttribute("data-sc-sym");
        var kVal = krangeBtn.getAttribute("data-sc-krange") === "12M" ? "12M" : "6M";
        if (kSym) {
          if (isCnSym(kSym)) ui.cnKlineRange[kSym] = kVal;
          else if (isHkSym(kSym)) ui.hkKlineRange[kSym] = kVal;
          else ui.usKlineRange[kSym] = kVal;
          if (!patchCardEl(kSym)) redraw();
        }
        return;
      }

      var cnRetryBtn = t.closest("[data-sc-cn-retry]");
      if (cnRetryBtn) {
        e.stopPropagation();
        var rSym = cnRetryBtn.getAttribute("data-sc-sym");
        if (rSym) {
          if (isCnSym(rSym)) {
            delete store.cnExt[rSym];
            enrichCnCard(rSym);
          } else if (isHkSym(rSym)) {
            delete store.hkExt[rSym];
            enrichHkCard(rSym);
          } else {
            delete store.usExt[rSym];
            enrichUsCard(rSym);
          }
          if (!patchCardEl(rSym)) redraw();
        }
        return;
      }

      var addBtn = t.closest("[data-sc-add]");
      if (addBtn) {
        e.stopPropagation();
        var asym = addBtn.getAttribute("data-sc-add");
        if (addBtn.closest(".sc-drop")) {
          ui.searchOpen = false;
          ui.query = "";
        }
        addCard(asym);
        return;
      }

      if (t.closest("[data-sc-stop]")) {
        e.stopPropagation();
        return;
      }

      var cfBtn = t.closest("[data-sc-cf]");
      if (cfBtn) {
        ui.cfFilter = cfBtn.getAttribute("data-sc-cf");
        if (ui.cfFilter === "ocf_neg") ui.sortBy = "ocf_asc";
        else if (ui.cfFilter === "fcf_neg") ui.sortBy = "fcf_asc";
        else if (ui.cfFilter === "fcf_pos") ui.sortBy = "fcf_desc";
        else if (ui.cfFilter === "ocf_pos" || ui.cfFilter === "all") ui.sortBy = "ocf_desc";
        ui.resultsOpen = ui.cfFilter !== "all" || ui.exFilter !== "all" || ui.profFilter !== "all" || ui.indFilter !== "all" || ui.qualFilter !== "all";
        ui.resultsLimit = 12;
        redraw();
        return;
      }

      var exBtn = t.closest("[data-sc-ex]");
      if (exBtn) {
        ui.exFilter = exBtn.getAttribute("data-sc-ex");
        ui.resultsOpen = true;
        ui.resultsLimit = 12;
        redraw();
        return;
      }

      var profBtn = t.closest("[data-sc-prof]");
      if (profBtn) {
        ui.profFilter = profBtn.getAttribute("data-sc-prof");
        ui.resultsOpen = true;
        ui.resultsLimit = 12;
        redraw();
        return;
      }

      var qualBtn = t.closest("[data-sc-qual]");
      if (qualBtn) {
        ui.qualFilter = qualBtn.getAttribute("data-sc-qual") || "all";
        ui.resultsOpen = true;
        ui.resultsLimit = 12;
        redraw();
        return;
      }

      if (t.closest("[data-sc-adv]")) {
        ui.advOpen = !ui.advOpen;
        redraw();
        return;
      }

      if (t.closest("[data-sc-res-toggle]")) {
        ui.resultsOpen = !ui.resultsOpen;
        redraw();
        return;
      }

      if (t.closest("[data-sc-more]")) {
        ui.resultsLimit += 20;
        redraw();
        return;
      }

      var batchBtn = t.closest("[data-sc-batch]");
      if (batchBtn) {
        var n = parseInt(batchBtn.getAttribute("data-sc-batch"), 10) || 6;
        var rows = filteredRows();
        var toAdd = [];
        var list = loadCards();
        var isCn = isCnMarket();
        var isHk = isHkMarket();
        var usedCik = {};
        if (!isCn && !isHk) {
          list.forEach(function (s) { var ck = lookupCik(s); if (ck) usedCik[ck] = true; });
        }
        for (var i = 0; i < rows.length && toAdd.length < n; i++) {
          var bSym = rows[i].sym;
          var ck = (!isCn && !isHk) ? (rows[i].cik || lookupCik(bSym)) : "";
          if (list.indexOf(bSym) < 0 && toAdd.indexOf(bSym) < 0 && (!ck || !usedCik[ck])) {
            toAdd.push(bSym);
            if (ck) usedCik[ck] = true;
            if (isCn) enrichCnCard(bSym);
            else if (isHk) enrichHkCard(bSym);
            else enrichCard(bSym);
          }
        }
        // 保持筛选排序的前 N 顺位（第 1 名置顶，避免逐个 unshift 导致完全倒序）
        list = toAdd.concat(list);
        if (isCn) ui.cnCards = list;
        else if (isHk) ui.hkCards = list;
        else ui.cards = list;
        saveCards();
        redraw();
        return;
      }

      if (t.closest("[data-sc-clear-all]")) {
        var label = isCnMarket() ? "A股" : isHkMarket() ? "港股" : "美股";
        if (!window.confirm("确定清空当前所有已选" + label + "筛选公司卡片吗？（清空后可随时重新搜索添加）")) return;
        var curCards = loadCards();
        curCards.forEach(function (s) {
          delete ui.expandedCards[s];
          delete ui.cnHolderMode[s];
          delete ui.cnPanel[s];
          delete ui.cnKlineRange[s];
          delete ui.usHolderMode[s];
          delete ui.usPanel[s];
          delete ui.usKlineRange[s];
          delete ui.hkHolderMode[s];
          delete ui.hkPanel[s];
          delete ui.hkKlineRange[s];
        });
        if (isCnMarket()) ui.cnCards = [];
        else if (isHkMarket()) ui.hkCards = [];
        else ui.cards = [];
        saveCards();
        redraw();
        return;
      }

      if (t.closest("[data-sc-reset-default]")) {
        if (isCnMarket()) {
          ui.cnCards = DEFAULT_CN_CARDS.slice();
          ui.cnCards.forEach(enrichCnCard);
        } else if (isHkMarket()) {
          ui.hkCards = DEFAULT_HK_CARDS.slice();
          ui.hkCards.forEach(enrichHkCard);
        } else {
          ui.cards = DEFAULT_CARDS.slice();
          ui.cards.forEach(enrichCard);
        }
        saveCards();
        redraw();
        return;
      }

      if (t.closest("[data-sc-retry]")) {
        if (isCnMarket()) {
          store.cnError = null;
          store.cnLoaded = false;
          store.cnLoading = false;
          ensureCnData();
        } else if (isHkMarket()) {
          store.hkError = null;
          store.hkLoaded = false;
          store.hkLoading = false;
          ensureHkData();
        } else {
          store.error = null;
          store.loaded = false;
          store.loading = false;
          ensureData();
        }
        redraw();
        return;
      }

      // 点击卡片主体或「看详情」按钮 -> 跳转到「个股研究」详情页
      var card = t.closest("[data-sc-open]");
      if (card) {
        openStockDetail(card.getAttribute("data-sc-open"));
        return;
      }
    });

    if (!window._scDocClickBound) {
      window._scDocClickBound = true;
      document.addEventListener("click", function (e) {
        if (!ui.searchOpen || !isScreenerActive() || !ui.host) return;
        var target = e.target;
        if (target && target.closest && target.closest(".sc-search-wrap")) return;
        ui.searchOpen = false;
        var drop = ui.host.querySelector(".sc-drop");
        if (drop) drop.remove();
      });
    }

    host.addEventListener("keydown", function (e) {
      if (!isScreenerActive()) return;
      if (e.key === "Escape" && e.target && e.target.id === "sc-search-input") {
        if (ui.searchOpen) {
          e.preventDefault();
          ui.searchOpen = false;
          var drop = host.querySelector(".sc-drop");
          if (drop) drop.remove();
        }
        e.target.blur();
        return;
      }
      if (e.key === "Enter" && e.target && e.target.id === "sc-search-input") {
        if (scComposing || e.isComposing) return;
        var matches = searchUniverse(ui.query);
        if (matches.length) {
          e.preventDefault();
          ui.searchOpen = false;
          ui.query = "";
          if (!addCard(matches[0].sym)) redraw();
        }
        return;
      }
    });
  }

  // ---------------------------------------------------------------- hook registration
  window.StockDashHooks = window.StockDashHooks || {};
  window.StockDashHooks.renderScreener = function (appEl) {
    ui.host = appEl;
    bindHost(appEl);
    appEl.innerHTML = renderHtml();
    if (isCnMarket()) {
      if (!store.cnLoaded && !store.cnLoading) ensureCnData();
      else if (store.cnLoaded) loadCardsFor("CN").forEach(enrichCnCard);
    } else if (isHkMarket()) {
      if (!store.hkLoaded && !store.hkLoading) ensureHkData();
      else if (store.hkLoaded) loadCardsFor("HK").forEach(enrichHkCard);
    } else {
      if (!store.loaded && !store.loading) ensureData();
      else if (store.loaded) loadCardsFor("US").forEach(enrichCard);
    }
  };

  window.StockScreener = {
    filteredRows: filteredRows,
    industryOptionsFor: industryOptionsFor,
    analyzeCnCompany: analyzeCnCompany,
    renderMiniKline: renderCnMiniKline,
    ensureCardKline: ensureCardKline,
    compactExtForStorage: compactExtForStorage
  };
})();
