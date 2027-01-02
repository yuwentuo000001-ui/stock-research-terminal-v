/* 统一宏观日历 —— 聚合美联储 FOMC、美国非农 NFP、美国 CPI、美国 PCE 官方日程与数据 */
(function () {
  "use strict";

  var LS_FOLD = "stockdash.macroCal.fold.v1";
  var TYPE_META = {
    FOMC: { key: "FOMC", short: "FOMC", label: "美联储 FOMC", cls: "mc-t-fomc", upcomingText: "暂时未开启会议", pubTag: "已召开", upTag: "未召开" },
    NFP:  { key: "NFP",  short: "NFP",  label: "非农 NFP",    cls: "mc-t-nfp",  upcomingText: "暂时未公布",     pubTag: "已公布", upTag: "即将公布" },
    CPI:  { key: "CPI",  short: "CPI",  label: "美国 CPI",    cls: "mc-t-cpi",  upcomingText: "暂时未公布",     pubTag: "已公布", upTag: "即将公布" },
    PCE:  { key: "PCE",  short: "PCE",  label: "美国 PCE",    cls: "mc-t-pce",  upcomingText: "暂时未公布",     pubTag: "已公布", upTag: "即将公布" },
    EARNINGS: { key: "EARNINGS", short: "财报日 · 预计", label: "财报日（预计）", cls: "mc-t-earn", upcomingText: "预计财报日（Yahoo Finance）", pubTag: "预计日期已过", upTag: "预计" }
  };
  var EARN_SOURCE = "Yahoo Finance（预计日期，以公司正式公告为准）";
  var EARN_DISCLAIMER = "Yahoo Finance 预计日期，正式公布时间以公司 IR / SEC 公告为准";

  var cache = {
    loading: null,
    loaded: false,
    error: null,
    events: [],
    byId: {},
    sources: []
  };

  var ui = {
    year: "ALL",          // "ALL" | "2026" | "2027"
    type: "ALL",          // "ALL" | "FOMC" | "NFP" | "CPI" | "PCE" | "EARNINGS"
    status: "ALL",        // "ALL" | "upcoming" | "published"
    viewMode: "list",     // "list" | "grid"
    gridMonth: "",        // "YYYY-MM"
    query: "",
    onlyWatchEarn: false,
    foldUpcoming: false,
    foldPublished: false
  };

  var modalEl = null;
  var countdownTimer = null;

  function esc(s) {
    return String(s === null || s === undefined ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function isNum(v) { return typeof v === "number" && isFinite(v); }
  function safeUrl(u) {
    var SD = window.StockDash;
    if (SD && SD.safeUrl) { var r = SD.safeUrl(u); return r === "#" ? "" : r; }
    return /^https?:\/\//i.test(u || "") ? u : "";
  }
  function fmtSignedPct(v, digits) {
    if (!isNum(v)) return "—";
    var d = digits === undefined ? 1 : digits;
    var s = v > 0 ? "+" : v < 0 ? "−" : "";
    return s + Math.abs(v).toFixed(d) + "%";
  }
  function fmtSignedK(v) {
    if (!isNum(v)) return "—";
    var s = v > 0 ? "+" : v < 0 ? "−" : "";
    return s + Math.abs(v).toLocaleString("en-US") + "K";
  }
  function fmtBeijingTime(iso) {
    if (!iso) return "未知";
    var SD = window.StockDash;
    if (SD && SD.fmtBjTime) {
      var s = SD.fmtBjTime(iso);
      return /^\d{4}-\d{2}-\d{2}\s/.test(s) ? s + " UTC+8" : s;
    }
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    try {
      var out = new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai",
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", hour12: false
      }).format(d);
      return out.replace(/\//g, "-") + " UTC+8";
    } catch (e) { return String(iso); }
  }
  function fmtSlashDate(d) {
    if (!d) return "—";
    var p = String(d).split("-");
    return p.length === 3 ? p[0] + "/" + p[1] + "/" + p[2] : d;
  }
  function fmtMonthHeading(ym) {
    var p = String(ym || "").split("-");
    return p.length === 2 ? p[0] + " 年 " + Number(p[1]) + " 月" : ym;
  }
  function fmtCountdown(targetTs) {
    if (!isNum(targetTs)) return "时间待定";
    var diff = targetTs - Date.now();
    if (diff <= 0) return "已到公布时间，待官方更新";
    var mins = Math.floor(diff / 60000);
    var days = Math.floor(mins / 1440);
    var hours = Math.floor((mins % 1440) / 60);
    var remMins = mins % 60;
    if (days > 0) return "距公布还有 " + days + " 天 " + hours + " 小时 " + remMins + " 分";
    if (hours > 0) return "距公布还有 " + hours + " 小时 " + remMins + " 分";
    return "距公布还有 " + Math.max(1, remMins) + " 分钟";
  }

  function loadFoldState() {
    try {
      var raw = localStorage.getItem(LS_FOLD);
      if (!raw) return;
      var o = JSON.parse(raw);
      if (typeof o.foldUpcoming === "boolean") ui.foldUpcoming = o.foldUpcoming;
      if (typeof o.foldPublished === "boolean") ui.foldPublished = o.foldPublished;
      if (o.viewMode === "list" || o.viewMode === "grid") ui.viewMode = o.viewMode;
      if (typeof o.onlyWatchEarn === "boolean") ui.onlyWatchEarn = o.onlyWatchEarn;
    } catch (e) {}
  }
  function saveFoldState() {
    try {
      localStorage.setItem(LS_FOLD, JSON.stringify({
        foldUpcoming: ui.foldUpcoming,
        foldPublished: ui.foldPublished,
        viewMode: ui.viewMode,
        onlyWatchEarn: ui.onlyWatchEarn
      }));
    } catch (e) {}
  }

  function fomcActionLabel(m) {
    if (m.action === "hold") return "维持不变";
    if (m.action === "cut") return "降息" + (isNum(m.changeBp) ? " " + Math.abs(m.changeBp) + "bp" : "");
    if (m.action === "hike") return "加息" + (isNum(m.changeBp) ? " " + Math.abs(m.changeBp) + "bp" : "");
    return m.action || "—";
  }

  function normalizeFomc(data) {
    if (!data || !Array.isArray(data.meetings)) return [];
    return data.meetings.map(function (m) {
      var bj = m.beijing || {};
      var pub = m.status === "held";
      var metrics = [];
      if (pub) {
        if (m.targetRange) metrics.push({ label: "目标利率", value: m.targetRange });
        metrics.push({ label: "利率决议", value: fomcActionLabel(m) });
        if (m.vote && m.vote.text) metrics.push({ label: "投票", value: m.vote.text });
      }
      var title = "美联储 " + m.year + "年" + String(m.monthLabel || "").replace(/\s+/g, "") + " FOMC 议息会议" + (m.sep ? "（含点阵图）" : "");
      var links = [];
      if (safeUrl(m.statementUrl)) links.push({ label: "FOMC 官方声明", url: m.statementUrl, primary: true });
      if (safeUrl(m.pressConferenceUrl)) links.push({ label: "主席新闻发布会", url: m.pressConferenceUrl });
      if (safeUrl(m.sepUrl)) links.push({ label: "经济预测与点阵图 (SEP)", url: m.sepUrl });
      if (safeUrl(m.minutesUrl)) links.push({ label: "会议纪要", url: m.minutesUrl });
      if (!links.length && safeUrl(data.sourceUrl)) links.push({ label: "美联储 FOMC 官方日程", url: data.sourceUrl, primary: true });

      var bjDate = bj.beijingDate || m.decisionDate || "";
      var bjYear = Number(String(bjDate).slice(0, 4)) || Number(m.year);
      return {
        id: m.id,
        type: "FOMC",
        year: bjYear,
        beijingDate: bjDate,
        beijingTime: bj.beijingTime || "",
        beijingIso: bj.beijingIso || "",
        usDateText: m.usDateText || m.decisionDate || "",
        usTimeText: m.releaseTimeEt || (bj.usTimeZone ? "2:00 p.m. " + bj.usTimeZone : ""),
        ts: bj.beijingIso ? Date.parse(bj.beijingIso) : NaN,
        monthKey: String(bjDate).slice(0, 7),
        published: pub,
        title: title,
        metrics: metrics,
        summaryZh: m.summaryZh || "",
        takeawaysZh: Array.isArray(m.takeawaysZh) ? m.takeawaysZh : [],
        links: links,
        updatedAt: data.updatedAt || "",
        sourceName: "Federal Reserve（美联储官网）",
        raw: m
      };
    });
  }

  function normalizeNfp(data) {
    if (!data || !Array.isArray(data.releases)) return [];
    return data.releases.map(function (r) {
      var bj = r.beijing || {};
      var pub = r.status === "released";
      var metrics = [];
      if (pub) {
        if (isNum(r.payrollChangeK)) {
          var rev = isNum(r.payrollChangeRevisedK) && r.payrollChangeRevisedK !== r.payrollChangeK
            ? "（修正 " + fmtSignedK(r.payrollChangeRevisedK) + "）" : "";
          metrics.push({ label: "新增非农", value: fmtSignedK(r.payrollChangeK) + rev });
        }
        if (isNum(r.unemploymentRate)) metrics.push({ label: "失业率", value: r.unemploymentRate.toFixed(1) + "%" });
        if (isNum(r.aheYoyPct)) metrics.push({ label: "时薪同比", value: fmtSignedPct(r.aheYoyPct, 1) });
      }
      var title = "美国 " + (r.title || ((r.refLabel || "") + "非农就业报告"));
      var links = [];
      if (safeUrl(r.releaseUrl)) links.push({ label: "BLS 官方新闻稿", url: r.releaseUrl, primary: true });
      if (safeUrl(r.archiveSnapshotUrl)) links.push({ label: "Internet Archive 官方快照", url: r.archiveSnapshotUrl });
      if (!links.length && safeUrl(data.sourceUrl)) links.push({ label: "BLS 非农发布日程", url: data.sourceUrl, primary: true });

      var bjDate = bj.beijingDate || r.releaseDate || "";
      var bjYear = Number(String(bjDate).slice(0, 4)) || Number(r.year);
      return {
        id: r.id,
        type: "NFP",
        year: bjYear,
        beijingDate: bjDate,
        beijingTime: bj.beijingTime || "",
        beijingIso: bj.beijingIso || "",
        usDateText: r.usDateText || r.releaseDate || "",
        usTimeText: r.releaseTimeEt ? (r.releaseTimeEt + " " + (bj.usTimeZone || "ET")) : "",
        ts: bj.beijingIso ? Date.parse(bj.beijingIso) : NaN,
        monthKey: String(bjDate).slice(0, 7),
        published: pub,
        title: title,
        metrics: metrics,
        summaryZh: r.summaryZh || "",
        takeawaysZh: Array.isArray(r.takeawaysZh) ? r.takeawaysZh : [],
        links: links,
        updatedAt: data.updatedAt || "",
        sourceName: "BLS（美国劳工统计局）",
        raw: r
      };
    });
  }

  function normalizeCpi(data) {
    if (!data || !Array.isArray(data.releases)) return [];
    return data.releases.map(function (r) {
      var bj = r.beijing || {};
      var pub = r.status === "released";
      var metrics = [];
      if (pub) {
        if (isNum(r.headlineYoy)) metrics.push({ label: "CPI 同比", value: fmtSignedPct(r.headlineYoy, 1) });
        if (isNum(r.coreYoy)) metrics.push({ label: "核心同比", value: fmtSignedPct(r.coreYoy, 1) });
        if (isNum(r.headlineMom)) metrics.push({ label: "CPI 环比", value: fmtSignedPct(r.headlineMom, 1) });
        if (isNum(r.coreMom)) metrics.push({ label: "核心环比", value: fmtSignedPct(r.coreMom, 1) });
      }
      var baseTitle = r.title || ((r.refLabel || "") + " CPI");
      var title = "美国 " + baseTitle + (baseTitle.indexOf("通胀") >= 0 ? "" : " 通胀数据");
      var links = [];
      if (safeUrl(r.releaseUrl)) links.push({ label: "BLS CPI 官方新闻稿", url: r.releaseUrl, primary: true });
      if (safeUrl(r.archiveSnapshotUrl)) links.push({ label: "Internet Archive 官方快照", url: r.archiveSnapshotUrl });
      if (!links.length && safeUrl(data.sourceUrl)) links.push({ label: "BLS CPI 发布日程", url: data.sourceUrl, primary: true });

      var bjDate = bj.beijingDate || r.releaseDate || "";
      var bjYear = Number(String(bjDate).slice(0, 4)) || Number(r.year);
      return {
        id: r.id,
        type: "CPI",
        year: bjYear,
        beijingDate: bjDate,
        beijingTime: bj.beijingTime || "",
        beijingIso: bj.beijingIso || "",
        usDateText: r.usDateText || r.releaseDate || "",
        usTimeText: r.releaseTimeEt ? (r.releaseTimeEt + " " + (bj.usTimeZone || "ET")) : "",
        ts: bj.beijingIso ? Date.parse(bj.beijingIso) : NaN,
        monthKey: String(bjDate).slice(0, 7),
        published: pub,
        title: title,
        metrics: metrics,
        summaryZh: r.summaryZh || "",
        takeawaysZh: Array.isArray(r.takeawaysZh) ? r.takeawaysZh : [],
        links: links,
        updatedAt: data.updatedAt || "",
        sourceName: "BLS（美国劳工统计局）",
        raw: r
      };
    });
  }

  function normalizePce(data) {
    if (!data || !Array.isArray(data.releases)) return [];
    return data.releases.map(function (r) {
      var bj = r.beijing || {};
      var pub = r.status === "released";
      var metrics = [];
      if (pub) {
        if (isNum(r.headlineYoy)) metrics.push({ label: "PCE 同比", value: fmtSignedPct(r.headlineYoy, 1) });
        if (isNum(r.coreYoy)) metrics.push({ label: "核心同比", value: fmtSignedPct(r.coreYoy, 1) });
        if (isNum(r.headlineMom)) metrics.push({ label: "PCE 环比", value: fmtSignedPct(r.headlineMom, 1) });
        if (isNum(r.coreMom)) metrics.push({ label: "核心环比", value: fmtSignedPct(r.coreMom, 1) });
      }
      var baseTitle = r.title || ((r.refLabel || "") + " PCE");
      var title = "美国 " + baseTitle + (baseTitle.indexOf("物价") >= 0 ? "" : " 物价指数");
      var links = [];
      if (safeUrl(r.releaseUrl)) links.push({ label: "BEA 官方新闻稿", url: r.releaseUrl, primary: true });
      if (safeUrl(r.scheduleUrl)) links.push({ label: "BEA 发布日程", url: r.scheduleUrl, primary: !links.length });
      if (safeUrl(r.pdfUrl)) links.push({ label: "官方 PDF", url: r.pdfUrl });
      if (safeUrl(r.archiveSnapshotUrl)) links.push({ label: "Internet Archive 快照", url: r.archiveSnapshotUrl });
      if (!links.length && safeUrl(data.sourceUrl)) links.push({ label: "BEA 官方主页", url: data.sourceUrl, primary: true });

      var bjDate = bj.beijingDate || r.releaseDate || "";
      var bjYear = Number(String(bjDate).slice(0, 4)) || Number(r.year);
      return {
        id: r.id,
        type: "PCE",
        year: bjYear,
        beijingDate: bjDate,
        beijingTime: bj.beijingTime || "",
        beijingIso: bj.beijingIso || "",
        usDateText: r.usDateText || r.releaseDate || "",
        usTimeText: r.releaseTimeEt ? (r.releaseTimeEt + " " + (bj.usTimeZone || "ET")) : "",
        ts: bj.beijingIso ? Date.parse(bj.beijingIso) : NaN,
        monthKey: String(bjDate).slice(0, 7),
        published: pub,
        title: title,
        metrics: metrics,
        summaryZh: r.summaryZh || "",
        takeawaysZh: Array.isArray(r.takeawaysZh) ? r.takeawaysZh : [],
        links: links,
        updatedAt: data.updatedAt || "",
        sourceName: "BEA（美国经济分析局）",
        raw: r
      };
    });
  }

  function fetchJson(path, force) {
    if (window.StockDash && typeof window.StockDash.fetchJson === "function") {
      return window.StockDash.fetchJson(path, force ? { force: true } : undefined);
    }
    var u = force ? path + (path.indexOf("?") >= 0 ? "&" : "?") + "_r=" + Date.now() : path;
    return fetch(u, { cache: force ? "reload" : "no-cache" }).then(function (r) {
      if (!r.ok) throw new Error(path + " HTTP " + r.status);
      return r.json();
    });
  }

  var SOURCE_DEFS = [
    { key: "fomc", type: "美联储 FOMC", name: "Federal Reserve", path: "data/fomc.json", fallback: "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm", norm: normalizeFomc },
    { key: "nfp", type: "非农 NFP", name: "U.S. BLS", path: "data/nfp.json", fallback: "https://www.bls.gov/schedule/news_release/empsit.htm", norm: normalizeNfp },
    { key: "cpi", type: "美国 CPI", name: "U.S. BLS", path: "data/cpi.json", fallback: "https://www.bls.gov/schedule/news_release/cpi.htm", norm: normalizeCpi },
    { key: "pce", type: "美国 PCE", name: "U.S. BEA", path: "data/pce.json", fallback: "https://www.bea.gov/news/schedule/full", norm: normalizePce }
  ];

  function syncDynamicEvents() {
    if (!cache.loaded) return;
    var SD = window.StockDash;
    var liveStocks = (SD && SD.state && SD.state.data && Array.isArray(SD.state.data.stocks)) ? SD.state.data : null;
    if (liveStocks && liveStocks !== cache.stocksData) {
      cache.stocksData = liveStocks;
      var nonEarn = cache.events.filter(function (e) { return e.type !== "EARNINGS"; });
      var freshEarn = [];
      try { freshEarn = buildEarningsEvents(liveStocks); } catch (e) { freshEarn = []; }
      cache.earningsCount = freshEarn.length;
      cache.events = nonEarn.concat(freshEarn);
      cache.byId = {};
      cache.events.forEach(function (ev) { cache.byId[ev.id] = ev; });
    }
    // 跨午夜不冻结预计财报日的已过状态：每次渲染/访问前按当前北京时间动态更新
    var today = beijingToday();
    cache.events.forEach(function (ev) {
      if (ev && ev.type === "EARNINGS") {
        ev.published = !!(ev.beijingDate && ev.beijingDate < today);
      }
    });
  }

  function loadAll(force) {
    if (!force && cache.loaded) {
      syncDynamicEvents();
      return Promise.resolve(cache);
    }
    if (!force && cache.loading) return cache.loading;
    // 使用 allSettled：任一数据源加载失败时，其余数据源照常展示
    var stocksPromise = loadStocksData(force);
    cache.loading = Promise.allSettled(SOURCE_DEFS.map(function (d) { return fetchJson(d.path, force); }).concat([stocksPromise])).then(function (res) {
      var list = [];
      var failed = [];
      cache.sources = [];
      res.slice(0, SOURCE_DEFS.length).forEach(function (r, i) {
        var d = SOURCE_DEFS[i];
        if (r.status === "fulfilled" && r.value && typeof r.value === "object") {
          var data = r.value;
          try {
            list = list.concat(d.norm(data));
          } catch (e) {
            failed.push(d.type);
            cache.sources.push({ type: d.type, name: d.name, url: d.fallback, updatedAt: "", failed: true, stale: false });
            return;
          }
          cache.sources.push({ type: d.type, name: d.name, url: data.sourceUrl || d.fallback, updatedAt: data.updatedAt, stale: data.stale === true, failed: false });
        } else {
          failed.push(d.type);
          cache.sources.push({ type: d.type, name: d.name, url: d.fallback, updatedAt: "", failed: true, stale: false });
        }
      });
      // 自选股 / 追踪股预计财报日（仅使用 stocks.json 中已核实的 nextEarnings）
      var sr = res[SOURCE_DEFS.length];
      cache.stocksData = sr && sr.status === "fulfilled" ? sr.value : null;
      cache.stocksFailed = !(sr && sr.status === "fulfilled");
      var earnEvents = [];
      try { earnEvents = buildEarningsEvents(cache.stocksData); } catch (e) { earnEvents = []; }
      cache.earningsCount = earnEvents.length;
      if (cache.stocksFailed) failed.push("预计财报日");
      list = list.concat(earnEvents);

      if (failed.filter(function (f) { return f !== "预计财报日"; }).length === SOURCE_DEFS.length && !earnEvents.length) {
        throw new Error("4 个宏观数据源均加载失败");
      }
      cache.failedSources = failed;
      cache.events = list;
      cache.byId = {};
      list.forEach(function (ev) { cache.byId[ev.id] = ev; });
      cache.loaded = true;
      cache.error = null;
      return cache;
    }).catch(function (err) {
      cache.error = err && err.message ? err.message : "加载宏观数据失败";
      cache.loading = null;
      throw err;
    });
    return cache.loading;
  }


  function loadStocksData(force) {
    var SD = window.StockDash;
    if (!force && SD && SD.state && SD.state.data && Array.isArray(SD.state.data.stocks)) {
      return Promise.resolve(SD.state.data);
    }
    return fetchJson("data/stocks.json", force).catch(function () {
      if (SD && SD.state && SD.state.data && Array.isArray(SD.state.data.stocks)) return SD.state.data;
      throw new Error("data/stocks.json load failed");
    });
  }

  function beijingToday() {
    try {
      var parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
      if (/^\d{4}-\d{2}-\d{2}$/.test(parts)) return parts;
    } catch (e) {}
    var d = new Date(Date.now() + 8 * 3600000);
    return d.toISOString().slice(0, 10);
  }

  function yahooQuoteUrl(ticker) {
    return "https://finance.yahoo.com/quote/" + encodeURIComponent(ticker) + "/";
  }

  // 仅解析 stocks.json 中 valuation.nextEarnings 的 YYYY-MM-DD（如 "2027-02-24（预计）"），不推算、不补时间
  function buildEarningsEvents(data) {
    if (!data || !Array.isArray(data.stocks)) return [];
    var today = beijingToday();
    var out = [];
    data.stocks.forEach(function (st) {
      if (!st || !st.ticker) return;
      var v = st.valuation || {};
      var raw = typeof v.nextEarnings === "string" ? v.nextEarnings : "";
      var m = raw.match(/(\d{4})-(\d{2})-(\d{2})/);
      if (!m) return; // 「官方未公布 / 暂无权威日程」等：不生成事件
      var date = m[1] + "-" + m[2] + "-" + m[3];
      var chk = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
      if (chk.getUTCFullYear() !== Number(m[1]) || chk.getUTCMonth() !== Number(m[2]) - 1 || chk.getUTCDate() !== Number(m[3])) return;
      var name = st.name || st.ticker;
      var past = date < today;
      out.push({
        id: "earn-" + st.ticker,
        type: "EARNINGS",
        ticker: st.ticker,
        stockName: name,
        year: Number(m[1]),
        beijingDate: date,
        beijingTime: "",
        beijingIso: "",
        dateOnly: true,
        usDateText: "",
        usTimeText: "",
        ts: Date.parse(date + "T00:00:00+08:00"),
        sortTs: Date.parse(date + "T00:00:00+08:00"),
        monthKey: date.slice(0, 7),
        published: past,
        title: name + " (" + st.ticker + ") 预计财报日",
        metrics: [],
        summaryZh: "",
        takeawaysZh: [],
        links: [{ label: "Yahoo Finance 个股页", url: yahooQuoteUrl(st.ticker), primary: true }],
        updatedAt: data.updatedAt || "",
        sourceName: EARN_SOURCE,
        nextEarningsRaw: raw,
        nextEarningsSource: v.nextEarningsSource || "Yahoo Finance",
        raw: st
      });
    });
    return out;
  }

  function isInWatchlist(ticker) {
    try {
      var SD = window.StockDash;
      if (SD && SD.watchlist && SD.watchlist.isInWatchlist) return SD.watchlist.isInWatchlist(ticker);
    } catch (e) {}
    return false;
  }

  function evSortTs(e) {
    return isNum(e.sortTs) ? e.sortTs : (isNum(e.ts) ? e.ts : 0);
  }

  function nextUpcomingList() {
    var now = Date.now();
    // 倒计时横幅只针对有精确公布时刻的宏观事件（不含仅有日期的预计财报日）
    var up = cache.events
      .filter(function (e) { return !e.published && e.type !== "EARNINGS"; })
      .sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
    // 只取尚未到公布时间的事件：当前事件到点后自动顺延到下一项
    return up.filter(function (e) { return isNum(e.ts) && e.ts > now; });
  }

  // 后续预告：宏观事件 + 预计财报日，按日期 / 时间正序
  function nextGlanceList(excludeId) {
    var now = Date.now();
    var today = beijingToday();
    return cache.events.filter(function (e) {
      if (e.published || e.id === excludeId) return false;
      if (e.type === "EARNINGS") return e.beijingDate >= today;
      return isNum(e.ts) && e.ts > now;
    }).sort(function (a, b) { return evSortTs(a) - evSortTs(b); });
  }

  function renderCountdownBanner() {
    var list = nextUpcomingList();
    if (!list.length) {
      var pending = cache.events.filter(function (e) { return !e.published; });
      if (!pending.length) return "";
      return '<section class="mc-banner" aria-label="下一项重磅数据"><div class="mc-banner-main">' +
        '<div class="mc-banner-top"><span class="mc-banner-kicker">下一项重磅数据</span>' +
        '<span class="mc-countdown" data-mc-countdown="" data-mc-next-id="">暂无后续已排期的公布时间</span></div>' +
        '<div class="mc-banner-time">已到期但尚未标记为已公布的事件，待官方数据更新后自动显示。</div></div></section>';
    }
    var next = list[0];
    var tm = TYPE_META[next.type];
    var chips = nextGlanceList(next.id).slice(0, 3);
    var h = '<section class="mc-banner" aria-label="下一项重磅数据">' +
      '<div class="mc-banner-main" data-mc-open="' + esc(next.id) + '" role="button" tabindex="0">' +
      '<div class="mc-banner-top">' +
        '<span class="mc-banner-kicker">下一项重磅数据</span>' +
        '<span class="mc-badge ' + tm.cls + '">' + esc(tm.short) + "</span>" +
        '<span class="mc-countdown" data-mc-countdown="' + esc(String(next.ts || "")) + '" data-mc-next-id="' + esc(next.id) + '">' + esc(fmtCountdown(next.ts)) + "</span>" +
      "</div>" +
      '<div class="mc-banner-title">' + esc(next.title) + "</div>" +
      '<div class="mc-banner-time">公布时间：' + esc(fmtSlashDate(next.beijingDate)) + (next.beijingTime ? " " + esc(next.beijingTime) : "") + " 北京时间（UTC+8）" +
        (next.usTimeText ? " · 美东 " + esc(next.usDateText) + " " + esc(next.usTimeText) : "") +
      "</div>" +
      "</div>";
    if (chips.length) {
      h += '<div class="mc-next-strip"><span class="mc-next-label">后续预告</span><div class="mc-next-chips">' +
        chips.map(function (ev) {
          var cm = TYPE_META[ev.type];
          return '<button type="button" class="mc-next-chip" data-mc-open="' + esc(ev.id) + '">' +
            '<span class="mc-badge ' + cm.cls + '">' + esc(cm.short) + "</span>" +
            '<span class="mc-next-date">' + esc(fmtSlashDate(ev.beijingDate).slice(5)) + (ev.type === "EARNINGS" ? "（预计）" : (ev.beijingTime ? " " + esc(ev.beijingTime) : "")) + "</span>" +
            '<span class="mc-next-title">' + esc(ev.type === "EARNINGS" ? ev.stockName + " " + ev.ticker + " 预计财报日" : ev.title.replace(/^美国\s+|^美联储\s+/, "")) + "</span>" +
            "</button>";
        }).join("") +
        "</div></div>";
    }
    h += "</section>";
    return h;
  }

  function renderCard(ev) {
    var tm = TYPE_META[ev.type];
    if (ev.type === "EARNINGS") return renderEarningsCard(ev, tm);
    var dateStr = fmtSlashDate(ev.beijingDate) + (ev.beijingTime ? " " + ev.beijingTime : "") + " 北京时间";
    var bodyHtml = "";
    if (ev.published && ev.metrics.length) {
      bodyHtml = '<div class="mc-metrics">' + ev.metrics.map(function (m) {
        return '<span class="mc-metric"><span class="mc-m-k">' + esc(m.label) + '</span><span class="mc-m-v">' + esc(m.value) + "</span></span>";
      }).join("") + "</div>";
    } else if (!ev.published) {
      bodyHtml = '<div class="mc-upcoming-note">' + esc(tm.upcomingText) + "</div>";
    } else {
      bodyHtml = '<div class="mc-upcoming-note">已公布（点击查看详情）</div>';
    }
    return '<article class="mc-card ' + (ev.published ? "is-pub" : "is-up") + '" data-mc-open="' + esc(ev.id) + '" role="button" tabindex="0">' +
      '<div class="mc-card-head">' +
        '<div class="mc-card-badges">' +
          '<span class="mc-badge ' + tm.cls + '">' + esc(tm.short) + "</span>" +
          '<span class="mc-status ' + (ev.published ? "pub" : "up") + '">' + esc(ev.published ? tm.pubTag : tm.upTag) + "</span>" +
        "</div>" +
        '<time class="mc-card-time">' + esc(dateStr) + "</time>" +
      "</div>" +
      '<div class="mc-card-title">' + esc(ev.title) + "</div>" +
      bodyHtml +
      '<div class="mc-card-foot"><span>' + esc(ev.sourceName) + '</span><span class="mc-more">查看详情 ›</span></div>' +
      "</article>";
  }

  function renderEarningsCard(ev, tm) {
    var inWl = isInWatchlist(ev.ticker);
    return '<article class="mc-card mc-card-earn ' + (ev.published ? "is-pub" : "is-up") + '" data-mc-open="' + esc(ev.id) + '" role="button" tabindex="0">' +
      '<div class="mc-card-head">' +
        '<div class="mc-card-badges">' +
          '<span class="mc-badge ' + tm.cls + '">' + esc(tm.short) + "</span>" +
          (inWl ? '<span class="mc-status mc-wl-tag">自选</span>' : "") +
          (ev.published ? '<span class="mc-status pub">' + esc(tm.pubTag) + "</span>" : "") +
        "</div>" +
        '<time class="mc-card-time">' + esc(fmtSlashDate(ev.beijingDate)) + "（预计）</time>" +
      "</div>" +
      '<div class="mc-card-title">' + esc(ev.title) + "</div>" +
      '<div class="mc-upcoming-note">' + esc(ev.published ? "预计日期已过，待数据更新下一次财报日" : "预计财报日 · 具体公布时间以公司正式公告为准") + "</div>" +
      '<div class="mc-card-foot"><span>' + esc(ev.sourceName) + '</span><span class="mc-more">查看详情 ›</span></div>' +
      "</article>";
  }

  function renderMonthGrouped(list) {
    if (!list.length) return '<p class="muted small" style="margin:8px 0">当前筛选条件下暂无事件。</p>';
    var groups = [];
    var map = {};
    list.forEach(function (ev) {
      var k = ev.monthKey || "未知月份";
      if (!map[k]) { map[k] = { key: k, items: [] }; groups.push(map[k]); }
      map[k].items.push(ev);
    });
    return groups.map(function (g) {
      return '<div class="mc-month-group">' +
        '<div class="mc-month-head"><span>' + esc(fmtMonthHeading(g.key)) + '</span><span class="muted small">' + g.items.length + " 项</span></div>" +
        '<div class="mc-grid">' + g.items.map(renderCard).join("") + "</div>" +
        "</div>";
    }).join("");
  }

  function isHeldOrWatched(ticker) {
    if (!ticker) return false;
    if (isInWatchlist(ticker)) return true;
    try {
      if (window.StockPortfolio && typeof window.StockPortfolio.getAll === "function") {
        var hm = window.StockPortfolio.getAll();
        if (hm && hm[ticker]) return true;
      }
    } catch (e) {}
    return false;
  }

  function filterEvents(events, opts) {
    opts = opts || {};
    var year = opts.year || "ALL";
    var type = opts.type || "ALL";
    var status = opts.status || "ALL";
    var onlyWatchEarn = !!opts.onlyWatchEarn;
    var q = String(opts.query || "").trim().toLowerCase();
    return (Array.isArray(events) ? events : []).filter(function (e) {
      if (!e) return false;
      if (year !== "ALL" && String(e.year) !== year) return false;
      if (type !== "ALL" && e.type !== type) return false;
      if (status === "upcoming" && e.published) return false;
      if (status === "published" && !e.published) return false;
      if (onlyWatchEarn && e.type === "EARNINGS" && !isHeldOrWatched(e.ticker)) return false;
      if (q) {
        var metricStr = (e.metrics || []).map(function (m) { return (m.label || "") + " " + (m.value || ""); }).join(" ");
        var hay = (
          String(e.title || "") + " " + String(e.type || "") + " " +
          String(e.ticker || "") + " " + String(e.stockName || "") + " " +
          String(e.beijingDate || "") + " " + String(e.summaryZh || "") + " " + metricStr
        ).toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
  }

  function pad2(n) { return (n < 10 ? "0" : "") + n; }

  function shiftYm(ym, delta) {
    var p = String(ym || "").split("-");
    if (p.length !== 2) return ym;
    var y = Number(p[0]), m = Number(p[1]) - 1 + delta;
    var d = new Date(Date.UTC(y, m, 1));
    return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1);
  }

  /**
   * 构建标准 7 列月历网格（周一 ~ 周日），每格含公历日期、是否本月、是否今日与当日事件列表
   */
  function buildMonthGrid(ym, events, todayOverride) {
    var p = String(ym || "").split("-");
    var y = Number(p[0]), m = Number(p[1]);
    if (!isFinite(y) || !isFinite(m) || m < 1 || m > 12) {
      var td = todayOverride || beijingToday();
      y = Number(td.slice(0, 4));
      m = Number(td.slice(5, 7));
    }
    var targetYm = y + "-" + pad2(m);
    var today = todayOverride || beijingToday();
    var byDate = {};
    (Array.isArray(events) ? events : []).forEach(function (ev) {
      if (!ev || !ev.beijingDate) return;
      if (!byDate[ev.beijingDate]) byDate[ev.beijingDate] = [];
      byDate[ev.beijingDate].push(ev);
    });
    Object.keys(byDate).forEach(function (k) {
      byDate[k].sort(function (a, b) { return evSortTs(a) - evSortTs(b); });
    });

    var firstDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay(); // 0=Sun..6=Sat
    var lead = (firstDow + 6) % 7; // 周一为第 0 列
    var daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    var totalCells = Math.ceil((lead + daysInMonth) / 7) * 7;
    var cells = [];
    var monthEventCount = 0;

    for (var i = 0; i < totalCells; i++) {
      var d = new Date(Date.UTC(y, m - 1, 1 - lead + i));
      var cy = d.getUTCFullYear();
      var cm = d.getUTCMonth() + 1;
      var cd = d.getUTCDate();
      var ymd = cy + "-" + pad2(cm) + "-" + pad2(cd);
      var inMonth = (cy === y && cm === m);
      var evs = byDate[ymd] || [];
      if (inMonth) monthEventCount += evs.length;
      cells.push({
        ymd: ymd,
        day: cd,
        inMonth: inMonth,
        isToday: ymd === today,
        events: evs
      });
    }
    return {
      ym: targetYm,
      year: y,
      month: m,
      heading: y + " 年 " + m + " 月",
      monthEventCount: monthEventCount,
      cells: cells
    };
  }

  function resolveActiveGridMonth(filtered) {
    var todayYm = beijingToday().slice(0, 7);
    if (/^\d{4}-\d{2}$/.test(ui.gridMonth || "")) {
      if (ui.year === "ALL" || ui.gridMonth.slice(0, 4) === ui.year) return ui.gridMonth;
    }
    if (ui.year === "ALL" || todayYm.slice(0, 4) === ui.year) return todayYm;
    var first = (filtered || []).slice().sort(function (a, b) { return evSortTs(a) - evSortTs(b); })[0];
    if (first && first.monthKey && /^\d{4}-\d{2}$/.test(first.monthKey)) return first.monthKey;
    return ui.year + "-01";
  }

  function renderMonthGridView(filtered) {
    var ym = resolveActiveGridMonth(filtered);
    ui.gridMonth = ym;
    var grid = buildMonthGrid(ym, filtered);
    var availMonths = [];
    cache.events.forEach(function (e) {
      if (e && e.monthKey && /^\d{4}-\d{2}$/.test(e.monthKey) && availMonths.indexOf(e.monthKey) < 0) {
        availMonths.push(e.monthKey);
      }
    });
    if (availMonths.indexOf(ym) < 0) availMonths.push(ym);
    availMonths.sort();

    var monthOpts = availMonths.map(function (mk) {
      return '<option value="' + esc(mk) + '"' + (mk === ym ? " selected" : "") + ">" + esc(fmtMonthHeading(mk)) + "</option>";
    }).join("");

    var weekdays = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
    var monthEvents = filtered.filter(function (e) { return e.monthKey === ym; })
      .sort(function (a, b) { return evSortTs(a) - evSortTs(b); });

    var cellsHtml = grid.cells.map(function (c) {
      var cls = "mc-cal-cell" + (c.inMonth ? "" : " is-out") + (c.isToday ? " is-today" : "") + (c.events.length ? " has-ev" : "");
      var chips = c.events.map(function (ev) {
        var tm = TYPE_META[ev.type] || { short: ev.type, cls: "" };
        var shortTitle = ev.type === "EARNINGS"
          ? (ev.stockName || ev.ticker) + " 财报"
          : (ev.type === "FOMC" ? "FOMC 决议" : ev.type === "NFP" ? "非农 NFP" : ev.type === "CPI" ? "美国 CPI" : "美国 PCE");
        var timePrefix = ev.beijingTime ? ev.beijingTime + " " : "";
        return '<button type="button" class="mc-cal-ev ' + esc(tm.cls) + (ev.published ? " is-pub" : " is-up") + '" data-mc-open="' + esc(ev.id) + '" title="' + esc(ev.title + " · " + ev.beijingDate + (ev.beijingTime ? " " + ev.beijingTime : "")) + '">' +
          '<span class="mc-cal-ev-t">' + esc(timePrefix + shortTitle) + "</span>" +
        "</button>";
      }).join("");
      return '<div class="' + cls + '">' +
        '<div class="mc-cal-day"><span>' + c.day + "</span>" + (c.isToday ? '<em class="mc-cal-today">今</em>' : "") + "</div>" +
        '<div class="mc-cal-evs">' + chips + "</div>" +
      "</div>";
    }).join("");

    var h = '<section class="card mc-cal-wrap" aria-label="宏观与财报月历网格">' +
      '<div class="mc-cal-bar">' +
        '<div class="mc-cal-nav">' +
          '<button type="button" class="btn pf-btn-sm" data-mc-month-nav="-1" aria-label="上一个月">◀ 上月</button>' +
          '<select id="mc-month-sel" class="mc-month-sel" aria-label="选择月份">' + monthOpts + "</select>" +
          '<button type="button" class="btn pf-btn-sm" data-mc-month-nav="1" aria-label="下一个月">下月 ▶</button>' +
          '<button type="button" class="btn pf-btn-sm" data-mc-month-today="1">回到今月</button>' +
        "</div>" +
        '<div class="mc-cal-meta muted small">本月匹配 <b>' + grid.monthEventCount + '</b> 项事件 · 点击事件胶囊查看详情与导出 .ics</div>' +
      "</div>" +
      '<div class="mc-cal-scroll"><div class="mc-cal-grid">' +
        weekdays.map(function (w) { return '<div class="mc-cal-wk">' + w + "</div>"; }).join("") +
        cellsHtml +
      "</div></div>";

    if (monthEvents.length) {
      h += '<div class="mc-cal-list">' +
        '<div class="mc-month-head"><span>' + esc(grid.heading) + '事件明细</span><span class="muted small">' + monthEvents.length + " 项</span></div>" +
        '<div class="mc-grid">' + monthEvents.map(renderCard).join("") + "</div>" +
      "</div>";
    } else {
      h += '<p class="muted small" style="margin:10px 0 0">本月在当前筛选条件下暂无事件，可切换月份或清空搜索词查看。</p>';
    }
    h += "</section>";
    return h;
  }

  function renderResultsBody(filtered, upcoming, published) {
    if (ui.viewMode === "grid") return renderMonthGridView(filtered);
    var h = "";
    // Upcoming section
    if (ui.status !== "published") {
      h += '<section class="mc-section">' +
        '<div class="mc-sec-head">' +
          '<h3>即将公布 <span class="muted small">共 ' + upcoming.length + " 项 · 按时间正序（最近在前）</span></h3>" +
          '<button type="button" class="mc-sec-toggle" data-mc-fold="upcoming" aria-expanded="' + (!ui.foldUpcoming) + '">' + (ui.foldUpcoming ? "展开 ▾" : "收起 ▴") + "</button>" +
        "</div>" +
        (ui.foldUpcoming ? '<div class="mc-folded-hint">已折叠 ' + upcoming.length + ' 项未公布事件，点击「展开未公布」查看。</div>' : renderMonthGrouped(upcoming)) +
      "</section>";
    }
    // Published section
    if (ui.status !== "upcoming") {
      h += '<section class="mc-section">' +
        '<div class="mc-sec-head">' +
          '<h3>已公布 <span class="muted small">共 ' + published.length + " 项 · 按时间倒序（最新在前）</span></h3>" +
          '<button type="button" class="mc-sec-toggle" data-mc-fold="published" aria-expanded="' + (!ui.foldPublished) + '">' + (ui.foldPublished ? "展开 ▾" : "收起 ▴") + "</button>" +
        "</div>" +
        (ui.foldPublished ? '<div class="mc-folded-hint">已折叠 ' + published.length + ' 项已公布事件，点击「展开已公布」查看。</div>' : renderMonthGrouped(published)) +
      "</section>";
    }
    return h;
  }

  function renderView() {
    syncDynamicEvents();
    // 年份按钮根据已加载事件中的年份动态生成（升序）
    var years = [];
    cache.events.forEach(function (e) {
      var y = String(e.year || "");
      if (/^\d{4}$/.test(y) && years.indexOf(y) < 0) years.push(y);
    });
    years.sort();
    if (ui.year !== "ALL" && years.indexOf(ui.year) < 0) ui.year = "ALL";

    function matchYear(e) { return ui.year === "ALL" || String(e.year) === ui.year; }
    function matchType(e) { return ui.type === "ALL" || e.type === ui.type; }
    function matchStatus(e) {
      if (ui.status === "upcoming" && e.published) return false;
      if (ui.status === "published" && !e.published) return false;
      return true;
    }
    // 年份按钮计数：在当前「事件类型 + 状态」筛选下的数量（不受年份筛选自身影响）
    var yearCounts = { ALL: 0 };
    years.forEach(function (y) { yearCounts[y] = 0; });
    cache.events.forEach(function (e) {
      if (!matchType(e) || !matchStatus(e)) return;
      yearCounts.ALL++;
      var y = String(e.year);
      if (yearCounts[y] !== undefined) yearCounts[y]++;
    });
    // 状态「全部」计数：在当前「年份 + 事件类型」筛选下的总数（不受状态筛选影响）
    var statusAllCount = cache.events.filter(function (e) { return matchYear(e) && matchType(e); }).length;

    var filtered = filterEvents(cache.events, ui);
    var upcoming = filtered.filter(function (e) { return !e.published; })
      .sort(function (a, b) { return evSortTs(a) - evSortTs(b); });
    var published = filtered.filter(function (e) { return e.published; })
      .sort(function (a, b) { return evSortTs(b) - evSortTs(a); });
    var exportUpcoming = filterEvents(cache.events, { year: ui.year, type: ui.type, status: "upcoming", onlyWatchEarn: ui.onlyWatchEarn, query: ui.query })
      .sort(function (a, b) { return evSortTs(a) - evSortTs(b); });

    var h = '<div class="section-head">' +
      '<h2 class="stock-title">宏观日历 <span class="n">美联储 FOMC · 非农 NFP · 美国 CPI · 美国 PCE · 自选股预计财报日（北京时间 UTC+8）</span></h2>' +
      '<div class="toolbar spacer">' +
        '<div class="seg" role="group" aria-label="日历视图切换">' +
          '<button type="button" data-mc-view="list" aria-pressed="' + (ui.viewMode === "list") + '">列表视图</button>' +
          '<button type="button" data-mc-view="grid" aria-pressed="' + (ui.viewMode === "grid") + '">月历网格</button>' +
        "</div>" +
      "</div>" +
    "</div>";

    if (cache.failedSources && cache.failedSources.length) {
      h += '<div class="mc-load-warn" role="status">部分数据源加载失败：' + esc(cache.failedSources.join("、")) + '，其余数据源已正常显示。请稍后刷新重试。</div>';
    }
    if (exportStatus) {
      h += '<div class="mc-ics-status" role="status">' + esc(exportStatus) + "</div>";
    }

    h += renderCountdownBanner();

    // Filters bar
    h += '<div class="card mc-filters">' +
      '<div class="mc-filter-row">' +
        '<span class="mc-filter-label">年份</span>' +
        '<div class="mc-pills" role="group" aria-label="年份筛选">' +
          [["ALL", "全部 (" + yearCounts.ALL + ")"]].concat(years.map(function (y) { return [y, y + " (" + yearCounts[y] + ")"]; })).map(function (o) {
            return '<button type="button" class="mc-pill" data-mc-year="' + o[0] + '" aria-pressed="' + (ui.year === o[0]) + '">' + esc(o[1]) + "</button>";
          }).join("") +
        "</div>" +
      "</div>" +
      '<div class="mc-filter-row">' +
        '<span class="mc-filter-label">事件</span>' +
        '<div class="mc-pills" role="group" aria-label="事件类型筛选">' +
          [["ALL", "全部", ""], ["FOMC", "美联储 FOMC", "mc-t-fomc"], ["NFP", "非农 NFP", "mc-t-nfp"], ["CPI", "美国 CPI", "mc-t-cpi"], ["PCE", "美国 PCE", "mc-t-pce"], ["EARNINGS", "财报日（预计）", "mc-t-earn"]].map(function (o) {
            return '<button type="button" class="mc-pill ' + o[2] + '" data-mc-type="' + o[0] + '" aria-pressed="' + (ui.type === o[0]) + '">' + esc(o[1]) + "</button>";
          }).join("") +
        "</div>" +
      "</div>" +
      '<div class="mc-filter-row mc-filter-bottom">' +
        '<span class="mc-filter-label">状态</span>' +
        '<div class="mc-pills" role="group" aria-label="状态筛选">' +
          [["ALL", "全部 (" + statusAllCount + ")"], ["upcoming", "即将公布"], ["published", "已公布"]].map(function (o) {
            return '<button type="button" class="mc-pill" data-mc-status="' + o[0] + '" aria-pressed="' + (ui.status === o[0]) + '">' + esc(o[1]) + "</button>";
          }).join("") +
        "</div>" +
        '<div class="mc-fold-actions">' +
          '<button type="button" class="btn mc-fold-btn mc-ics-btn" data-mc-ics-batch="1"' + (exportUpcoming.length ? "" : " disabled") + ' title="导出当前筛选下所有即将公布的事件（含预计财报日），可导入手机日历并带提醒">📅 导出日历 (.ics) · 即将公布 (' + exportUpcoming.length + ")</button>" +
          (ui.viewMode === "list" && ui.status !== "published" ? '<button type="button" class="btn mc-fold-btn" data-mc-fold="upcoming" aria-expanded="' + (!ui.foldUpcoming) + '">' + (ui.foldUpcoming ? "展开未公布" : "折叠未公布") + " (" + upcoming.length + ")</button>" : "") +
          (ui.viewMode === "list" && ui.status !== "upcoming" ? '<button type="button" class="btn mc-fold-btn" data-mc-fold="published" aria-expanded="' + (!ui.foldPublished) + '">' + (ui.foldPublished ? "展开已公布" : "折叠已公布") + " (" + published.length + ")</button>" : "") +
        "</div>" +
      "</div>" +
      '<div class="mc-filter-row mc-search-row">' +
        '<span class="mc-filter-label">检索</span>' +
        '<div class="mc-search-controls">' +
          '<input id="mc-search-input" class="pf-input mc-search-inp" type="search" value="' + esc(ui.query) + '" placeholder="搜事件/股票代码/指标（如 FOMC、NVDA、降息）…" aria-label="检索宏观与财报事件">' +
          '<button type="button" class="mc-pill' + (ui.onlyWatchEarn ? " mc-t-earn" : "") + '" data-mc-only-wl="1" aria-pressed="' + (!!ui.onlyWatchEarn) + '">仅自选/持仓财报</button>' +
          (ui.query ? '<button type="button" class="btn pf-btn-sm" data-mc-clear-q="1">清空搜索</button>' : "") +
        "</div>" +
      "</div>" +
    "</div>";

    h += '<div id="mc-results-body">' + renderResultsBody(filtered, upcoming, published) + "</div>";

    // Data source footer
    h += '<div class="src-foot mc-src-foot">' +
      '<div><strong>数据来源与更新时间（北京时间 UTC+8）：</strong></div>' +
      '<div class="mc-src-list">' + cache.sources.map(function (s) {
        if (s.failed) {
          return '<span>' + esc(s.type) + '：<a href="' + esc(safeUrl(s.url) || "#") + '" target="_blank" rel="noopener noreferrer">' + esc(s.name) + ' ↗</a><span class="mc-stale-badge mc-failed-badge">加载失败</span></span>';
        }
        return '<span>' + esc(s.type) + '：<a href="' + esc(safeUrl(s.url) || "#") + '" target="_blank" rel="noopener noreferrer">' + esc(s.name) + " ↗</a>（" + esc(fmtBeijingTime(s.updatedAt)) + "）" +
          (s.stale ? '<span class="mc-stale-badge" title="该数据源最近一次后台更新未能完整获取最新数据，当前沿用上一次缓存">缓存回退（可能滞后）</span>' : "") + "</span>";
      }).join("") + "</div></div>";

    return h;
  }

  // ---------------------------------------------------------------- RFC 5545 .ics 导出
  var exportStatus = "";
  var exportStatusTimer = null;

  function icsEscape(s) {
    return String(s === null || s === undefined ? "" : s)
      .replace(/\\/g, "\\\\")
      .replace(/;/g, "\\;")
      .replace(/,/g, "\\,")
      .replace(/\r\n|\r|\n/g, "\\n");
  }
  function utf8Len(cp) { return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4; }
  // RFC 5545 行折叠：每行不超过 75 字节（按 UTF-8 字节计，不拆开多字节字符），续行以空格开头
  function icsFold(line) {
    var out = [], cur = "", bytes = 0, limit = 75;
    for (var ch of line) {
      var b = utf8Len(ch.codePointAt(0));
      if (bytes + b > limit) {
        out.push(cur);
        cur = " ";
        bytes = 1;
      }
      cur += ch;
      bytes += b;
    }
    out.push(cur);
    return out.join("\r\n");
  }
  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function icsUtc(ms) {
    var d = new Date(ms);
    return d.getUTCFullYear() + pad2(d.getUTCMonth() + 1) + pad2(d.getUTCDate()) + "T" +
      pad2(d.getUTCHours()) + pad2(d.getUTCMinutes()) + pad2(d.getUTCSeconds()) + "Z";
  }
  function ymdCompact(ymd) { return String(ymd).replace(/-/g, ""); }
  function nextDayCompact(ymd) {
    var p = String(ymd).split("-").map(Number);
    var d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + 1));
    return d.getUTCFullYear() + pad2(d.getUTCMonth() + 1) + pad2(d.getUTCDate());
  }
  function eventStartMs(ev) {
    if (isNum(ev.ts)) return ev.ts;
    if (ev.beijingIso) { var t = Date.parse(ev.beijingIso); if (isNum(t)) return t; }
    if (ev.beijingDate && ev.beijingTime) {
      var t2 = Date.parse(ev.beijingDate + "T" + ev.beijingTime + ":00+08:00");
      if (isNum(t2)) return t2;
    }
    return NaN;
  }
  function primaryUrl(ev) {
    var links = ev.links || [];
    for (var i = 0; i < links.length; i++) if (links[i].primary && safeUrl(links[i].url)) return links[i].url;
    for (var j = 0; j < links.length; j++) if (safeUrl(links[j].url)) return links[j].url;
    return "";
  }
  function icsAlarm(trigger, desc) {
    return [
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      "DESCRIPTION:" + icsEscape(desc),
      "TRIGGER:" + trigger,
      "END:VALARM"
    ];
  }

  function icsEventLines(ev, stamp) {
    var tm = TYPE_META[ev.type];
    var url = primaryUrl(ev);
    var lines = ["BEGIN:VEVENT", "UID:" + icsEscape(ev.id + "@stock-research-terminal-v"), "DTSTAMP:" + stamp];
    var summary, desc;
    if (ev.type === "EARNINGS") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(ev.beijingDate || "")) return null;
      summary = ev.stockName + " (" + ev.ticker + ") 预计财报日（预计）";
      desc = "预计财报日：" + fmtSlashDate(ev.beijingDate) + "（预计）\n" + EARN_DISCLAIMER + "。数据来源：" + ev.sourceName + (url ? "\n" + url : "");
      lines.push("DTSTART;VALUE=DATE:" + ymdCompact(ev.beijingDate));
      lines.push("DTEND;VALUE=DATE:" + nextDayCompact(ev.beijingDate));
      lines.push("TRANSP:TRANSPARENT");
    } else {
      var start = eventStartMs(ev);
      if (!isNum(start)) return null; // 没有精确时刻的宏观事件不导出，避免臆造时间
      summary = "[" + tm.short + "] " + ev.title;
      desc = ev.title + "\n北京时间：" + fmtSlashDate(ev.beijingDate) + (ev.beijingTime ? " " + ev.beijingTime : "") + "（UTC+8）" +
        (ev.usTimeText ? "\n美国时间：" + (ev.usDateText || "") + " " + ev.usTimeText : "") +
        "\n来源：" + ev.sourceName + (url ? "\n" + url : "");
      lines.push("DTSTART:" + icsUtc(start));
      lines.push("DTEND:" + icsUtc(start + 30 * 60000));
    }
    lines.push("SUMMARY:" + icsEscape(summary));
    lines.push("DESCRIPTION:" + icsEscape(desc));
    // [FIX-B5] 剥离 URL 中可能混入的换行符，防止破坏 .ics 行结构
    var cleanUrl = url ? String(url).replace(/[\r\n]+/g, "").trim() : "";
    if (cleanUrl) lines.push("URL:" + cleanUrl);
    lines.push("CATEGORIES:" + icsEscape(tm.label));
    if (ev.type === "EARNINGS") {
      lines = lines.concat(icsAlarm("-P1D", summary + "：提前 1 天提醒"));
    } else {
      lines = lines.concat(icsAlarm("-P1D", summary + "：提前 1 天提醒"));
      lines = lines.concat(icsAlarm("-PT30M", summary + "：提前 30 分钟提醒"));
    }
    lines.push("END:VEVENT");
    return lines;
  }

  function buildIcs(events, calName) {
    var stamp = icsUtc(Date.now());
    var lines = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Stock Research Terminal//Macro Calendar//ZH",
      "CALSCALE:GREGORIAN",
      "METHOD:PUBLISH"
    ];
    if (calName) lines.push("X-WR-CALNAME:" + icsEscape(calName));
    var n = 0;
    (events || []).forEach(function (ev) {
      var el = icsEventLines(ev, stamp);
      if (el) { lines = lines.concat(el); n++; }
    });
    lines.push("END:VCALENDAR");
    return { text: lines.map(icsFold).join("\r\n") + "\r\n", count: n };
  }

  function downloadIcs(filename, text) {
    var blob = new Blob([text], { type: "text/calendar;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      if (a.parentNode) a.parentNode.removeChild(a);
      URL.revokeObjectURL(url);
    }, 4000);
  }

  function exportSingleIcs(id) {
    var ev = cache.byId[id];
    if (!ev) return;
    var res = buildIcs([ev], "股票投研看板 · 宏观日历");
    if (!res.count) return;
    var fname = (ev.type === "EARNINGS" ? "earnings-" + ev.ticker : ev.id) + ".ics";
    downloadIcs(fname.replace(/[^\w.\-]/g, "_"), res.text);
  }

  function exportBatchIcs() {
    var list = filterEvents(cache.events, { year: ui.year, type: ui.type, status: "upcoming", onlyWatchEarn: ui.onlyWatchEarn, query: ui.query })
      .sort(function (a, b) { return evSortTs(a) - evSortTs(b); });
    var res = buildIcs(list, "股票投研看板 · 宏观日历");
    if (!res.count) return;
    var tag = (ui.year !== "ALL" ? "-" + ui.year : "") + (ui.type !== "ALL" ? "-" + ui.type.toLowerCase() : "");
    downloadIcs("macro-calendar-upcoming" + tag + ".ics", res.text);
    exportStatus = "已导出 " + res.count + " 项即将公布事件到 .ics 文件（宏观事件含提前 1 天 / 30 分钟提醒，预计财报日为全天事件并提前 1 天提醒）。";
    rerenderIfActive();
    if (exportStatusTimer) clearTimeout(exportStatusTimer);
    exportStatusTimer = setTimeout(function () { exportStatus = ""; rerenderIfActive(); }, 8000);
  }

  function gotoStock(ticker) {
    var SD = window.StockDash;
    if (!SD || !SD.state || !ticker) return;
    closeModal();
    if (SD.findStock && SD.findStock(ticker)) {
      SD.state.view = ticker; if (SD.state.tab) { SD.state.tab = "stocks"; SD.state.lastStock = ticker; }
      if (SD.saveLayout) SD.saveLayout();
      SD.render();
    } else {
      // 该追踪股已被移出自选：以「预览」方式打开（不自动加回自选），刷新后由 search.js 恢复预览
      try {
        var bm = SD.baseStockMap ? SD.baseStockMap() : {};
        var bs = bm[ticker] || {};
        localStorage.setItem("stockdash.adhoc.v1", JSON.stringify({
          symbol: ticker, zh: bs.name || ticker, en: bs.nameEn || "",
          ex: "", market: /\.KS$/i.test(ticker) ? "KR" : /\.HK$/i.test(ticker) ? "HK" : "US", base: true
        }));
        var lay = {};
        try { lay = JSON.parse(localStorage.getItem("stockdash.layout.v1") || "{}") || {}; } catch (e2) { lay = {}; }
        lay.view = ticker;
        localStorage.setItem("stockdash.layout.v1", JSON.stringify(lay));
        try { history.replaceState(null, "", "#stocks/market/" + encodeURIComponent(ticker)); } catch (e3) {}
      } catch (e) {}
      location.reload();
      return;
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  // ---------------------------------------------------------------- Detail Modal
  function detailRows(ev) {
    var r = ev.raw || {};
    var rows = [
      ["事件类型", TYPE_META[ev.type].label],
      ["北京时间（UTC+8）", fmtSlashDate(ev.beijingDate) + (ev.beijingTime ? " " + ev.beijingTime : "")],
      ["美国时间", (ev.usDateText || "—") + (ev.usTimeText ? " " + ev.usTimeText : "")],
      ["当前状态", ev.published ? TYPE_META[ev.type].pubTag : TYPE_META[ev.type].upcomingText]
    ];
    if (ev.type === "FOMC" && ev.published) {
      if (r.targetRange) rows.push(["联邦基金目标利率区间", r.targetRange]);
      rows.push(["政策操作", fomcActionLabel(r)]);
      if (r.vote && r.vote.text) rows.push(["投票结果", r.vote.text]);
      if (r.dissentEn) rows.push(["异议说明（原文）", r.dissentEn]);
      if (r.minutesReleased) rows.push(["纪要公布日", r.minutesReleased]);
    } else if (ev.type === "NFP" && ev.published) {
      if (isNum(r.payrollChangeK)) rows.push(["新增非农就业（初值）", fmtSignedK(r.payrollChangeK)]);
      if (isNum(r.payrollChangeRevisedK) && r.payrollChangeRevisedK !== r.payrollChangeK) rows.push(["新增非农就业（最新修正）", fmtSignedK(r.payrollChangeRevisedK)]);
      if (isNum(r.unemploymentRate)) rows.push(["失业率", r.unemploymentRate.toFixed(1) + "%"]);
      if (isNum(r.aheLevel)) rows.push(["平均时薪", "$" + r.aheLevel.toFixed(2)]);
      if (isNum(r.aheMomPct)) rows.push(["平均时薪环比", fmtSignedPct(r.aheMomPct, 1)]);
      if (isNum(r.aheYoyPct)) rows.push(["平均时薪同比", fmtSignedPct(r.aheYoyPct, 1)]);
      if (isNum(r.lfpr)) rows.push(["劳动参与率", r.lfpr.toFixed(1) + "%"]);
    } else if (ev.type === "CPI" && ev.published) {
      rows.push(["CPI 同比（12 个月）", fmtSignedPct(r.headlineYoy, 1)]);
      rows.push(["CPI 环比（季调）", fmtSignedPct(r.headlineMom, 1)]);
      rows.push(["核心 CPI 同比", fmtSignedPct(r.coreYoy, 1)]);
      rows.push(["核心 CPI 环比（季调）", fmtSignedPct(r.coreMom, 1)]);
    } else if (ev.type === "PCE" && ev.published) {
      if (Array.isArray(r.months) && r.months.length > 1) {
        r.months.forEach(function (mo) {
          var lt = mo.latest || {};
          rows.push([mo.refLabel + " PCE 同比 / 环比", fmtSignedPct(lt.headlineYoy, 1) + " / " + fmtSignedPct(lt.headlineMom, 1)]);
          rows.push([mo.refLabel + " 核心 PCE 同比 / 环比", fmtSignedPct(lt.coreYoy, 1) + " / " + fmtSignedPct(lt.coreMom, 1)]);
        });
      } else {
        rows.push(["PCE 同比", fmtSignedPct(r.headlineYoy, 1)]);
        rows.push(["PCE 环比（季调）", fmtSignedPct(r.headlineMom, 1)]);
        rows.push(["核心 PCE 同比", fmtSignedPct(r.coreYoy, 1)]);
        rows.push(["核心 PCE 环比（季调）", fmtSignedPct(r.coreMom, 1)]);
      }
      if (r.revised) rows.push(["口径说明", "已含 BEA 后续官方修正"]);
    }
    rows.push(["数据来源", ev.sourceName]);
    rows.push(["数据更新时间", fmtBeijingTime(ev.updatedAt)]);
    return rows;
  }

  function ensureModal() {
    if (modalEl) return modalEl;
    modalEl = document.createElement("div");
    modalEl.className = "earn-modal mc-modal";
    modalEl.id = "mc-modal";
    modalEl.hidden = true;
    document.body.appendChild(modalEl);
    modalEl.addEventListener("click", function (e) {
      if (e.target.hasAttribute("data-mc-close") || e.target.closest("[data-mc-close]")) closeModal();
    });
    document.addEventListener("keydown", function (e) {
      if (!modalEl || modalEl.hidden) return;
      var SD = window.StockDash;
      if (SD && SD.handleModalKeydown) SD.handleModalKeydown(modalEl, e, closeModal);
      else if (e.key === "Escape") closeModal();
    });
    return modalEl;
  }

  var icsSingleBtn = function (ev) {
    return '<button type="button" class="btn mc-ics-btn" data-mc-ics="' + esc(ev.id) + '">📅 添加到手机日历 (.ics)</button>';
  };

  var mcLastFocus = null;
  function openEarningsModal(ev) {
    mcLastFocus = document.activeElement;
    var m = ensureModal();
    var tm = TYPE_META[ev.type];
    var inWl = isInWatchlist(ev.ticker);
    var rows = [
      ["股票", ev.stockName + "（" + ev.ticker + "）"],
      ["预计财报日", fmtSlashDate(ev.beijingDate) + "（预计）"],
      ["公布时刻", "未公布具体时刻（仅日期）"],
      ["当前状态", ev.published ? tm.pubTag : "预计 · 尚未公布"],
      ["自选状态", inWl ? "在当前自选股中" : "当前未在自选股中"],
      ["数据来源", ev.sourceName],
      ["数据更新时间", fmtBeijingTime(ev.updatedAt)]
    ];
    var body = '<div class="em-summary">' + esc(ev.stockName) + "（" + esc(ev.ticker) + "）预计财报日：" + esc(fmtSlashDate(ev.beijingDate)) + "（预计）</div>" +
      '<div class="mc-earn-disclaimer" role="note">' + esc(EARN_DISCLAIMER) + "</div>" +
      '<div class="em-sec"><h4>预计财报日信息</h4><table class="em-table em-meta"><tbody>' +
      rows.map(function (rw) { return "<tr><td>" + esc(rw[0]) + "</td><td>" + esc(rw[1]) + "</td></tr>"; }).join("") +
      "</tbody></table></div>" +
      '<div class="em-actions">' +
        '<button type="button" class="btn em-btn-primary" data-mc-goto="' + esc(ev.ticker) + '">查看该股详情</button>' +
        icsSingleBtn(ev) +
        ev.links.map(function (lk) {
          return '<a class="btn" href="' + esc(lk.url) + '" target="_blank" rel="noopener noreferrer">' + esc(lk.label) + " ↗</a>";
        }).join("") +
      "</div>" +
      '<p class="muted small mc-ics-hint">日历文件为「全天事件」，提前 1 天提醒；重复导入会更新同一事件，不会重复创建。</p>';
    m.innerHTML = '<div class="em-backdrop" data-mc-close></div>' +
      '<div class="em-dialog" role="dialog" aria-modal="true" aria-labelledby="mc-modal-title">' +
        '<div class="em-head">' +
          '<div class="em-titles">' +
            '<div class="em-company" id="mc-modal-title"><span class="mc-badge ' + tm.cls + '" style="margin-right:8px;vertical-align:middle">' + esc(tm.short) + "</span>" + esc(ev.title) + "</div>" +
            '<div class="em-sub">' + esc(fmtSlashDate(ev.beijingDate)) + "（预计） · " + esc(ev.sourceName) + "</div>" +
          "</div>" +
          '<button type="button" class="em-close" data-mc-close aria-label="关闭">×</button>' +
        "</div>" +
        '<div class="em-body">' + body + "</div>" +
      "</div>";
    m.hidden = false;
    document.documentElement.classList.add("earn-lock");
    var cls = m.querySelector(".em-close");
    if (cls) setTimeout(function () { cls.focus(); }, 20);
  }

  function openModal(id) {
    syncDynamicEvents();
    var ev = cache.byId[id];
    if (!ev) return;
    if (ev.type === "EARNINGS") { openEarningsModal(ev); return; }
    mcLastFocus = document.activeElement;
    var m = ensureModal();
    var tm = TYPE_META[ev.type];
    var rows = detailRows(ev);
    var body = "";
    if (ev.summaryZh) {
      body += '<div class="em-summary">' + esc(ev.summaryZh) + "</div>";
    } else if (!ev.published) {
      body += '<div class="em-summary">' + esc(tm.upcomingText) + " · 预计公布时间：" + esc(fmtSlashDate(ev.beijingDate)) + (ev.beijingTime ? " " + esc(ev.beijingTime) : "") + "（北京时间 UTC+8）</div>";
    }
    body += '<div class="em-sec"><h4>核验指标与日程信息</h4><table class="em-table em-meta"><tbody>' +
      rows.map(function (rw) { return "<tr><td>" + esc(rw[0]) + "</td><td>" + esc(rw[1]) + "</td></tr>"; }).join("") +
      "</tbody></table></div>";
    if (ev.takeawaysZh && ev.takeawaysZh.length) {
      body += '<div class="em-sec"><h4>官方要点摘要</h4><ul>' +
        ev.takeawaysZh.map(function (t) {
          return "<li>" + (t.topic ? "<strong>" + esc(t.topic) + "：</strong>" : "") + esc(t.text || "") + "</li>";
        }).join("") +
        "</ul></div>";
    }
    var macroSub = { FOMC: "fomc", NFP: "nfp", CPI: "cpi", PCE: "pce" }[ev.type];
    var macroBtn = macroSub ? '<button type="button" class="btn em-btn-primary mc-macro-btn" data-mc-macro="' + macroSub + '">查看宏观数据 →</button>' : "";
    body += '<div class="em-actions">' + macroBtn + icsSingleBtn(ev) + (ev.links && ev.links.length ? ev.links.map(function (lk) {
      return '<a class="btn' + (lk.primary ? " em-btn-primary" : "") + '" href="' + esc(lk.url) + '" target="_blank" rel="noopener noreferrer">' + esc(lk.label) + " ↗</a>";
    }).join("") : "") + "</div>" +
      '<p class="muted small mc-ics-hint">日历提醒：' + (ev.published ? "该事件已公布，仍可导出留存。" : "提前 1 天、提前 30 分钟各提醒一次。") + "重复导入会更新同一事件，不会重复创建。</p>";

    m.innerHTML = '<div class="em-backdrop" data-mc-close></div>' +
      '<div class="em-dialog" role="dialog" aria-modal="true" aria-labelledby="mc-modal-title">' +
        '<div class="em-head">' +
          '<div class="em-titles">' +
            '<div class="em-company" id="mc-modal-title"><span class="mc-badge ' + tm.cls + '" style="margin-right:8px;vertical-align:middle">' + esc(tm.short) + "</span>" + esc(ev.title) + "</div>" +
            '<div class="em-sub">' + esc(fmtSlashDate(ev.beijingDate)) + (ev.beijingTime ? " " + esc(ev.beijingTime) : "") + " 北京时间（UTC+8） · " + esc(ev.sourceName) + "</div>" +
          "</div>" +
          '<button type="button" class="em-close" data-mc-close aria-label="关闭">×</button>' +
        "</div>" +
        '<div class="em-body">' + body + "</div>" +
      "</div>";
    m.hidden = false;
    document.documentElement.classList.add("earn-lock");
    var cls = m.querySelector(".em-close");
    if (cls) setTimeout(function () { cls.focus(); }, 20);
  }

  function closeModal() {
    if (!modalEl || modalEl.hidden) return;
    modalEl.hidden = true;
    if (!document.querySelector(".earn-modal:not([hidden])")) document.documentElement.classList.remove("earn-lock");
    if (mcLastFocus && mcLastFocus.focus) try { mcLastFocus.focus({ preventScroll: true }); } catch (e) {}
    mcLastFocus = null;
  }

  function startCountdownTick() {
    if (countdownTimer) clearInterval(countdownTimer);
    // [FIX-B5] fmtCountdown 仅精确到分钟，原先每秒调用 nextUpcomingList() 全量筛选排序造成 CPU 空转；
    // 改为 15 秒轻量刷新，仅在到达目标发布时间戳时才重排切换下一事件，且文案未变不写 DOM
    countdownTimer = setInterval(function () {
      if (!isCalendarActive()) { clearInterval(countdownTimer); countdownTimer = null; return; }
      var el = document.querySelector("[data-mc-countdown]");
      if (!el) { clearInterval(countdownTimer); countdownTimer = null; return; }
      var rawTs = el.getAttribute("data-mc-countdown");
      var ts = rawTs !== "" && rawTs !== null ? Number(rawTs) : NaN;
      if (isFinite(ts) && Date.now() >= ts) {
        var shownId = el.getAttribute("data-mc-next-id") || "";
        var list = nextUpcomingList();
        var nextId = list.length ? list[0].id : "";
        if (nextId !== shownId) {
          rerenderIfActive();
          return;
        }
      }
      if (isFinite(ts)) {
        var txt = fmtCountdown(ts);
        if (el.textContent !== txt) el.textContent = txt;
      }
    }, 15000);
  }

  // [FIX-H2] 原先仅判断 state.view === "MACRO"，从日历切到宏观数据/公司筛选时 view 仍为 MACRO，导致异步回调或 8s 定时器覆写其他 Tab 的 #app
  function isCalendarActive() {
    var SD = window.StockDash;
    return !!(SD && SD.state && SD.state.tab === "calendar");
  }

  function stopTimers() {
    if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
    if (exportStatusTimer) { clearTimeout(exportStatusTimer); exportStatusTimer = null; }
  }

  // [FIX-H7] 宏观局部刷新后失效日历与 StockDash.fetchJson 内存缓存，避免切回日历或重试仍显示旧数据
  function invalidateCache() {
    cache.loaded = false;
    cache.loading = null;
    cache.error = null;
    if (window.StockDash && typeof window.StockDash.invalidateJsonCache === "function") {
      SOURCE_DEFS.forEach(function (d) { window.StockDash.invalidateJsonCache(d.path); });
      window.StockDash.invalidateJsonCache("data/stocks.json");
    }
  }

  function mount(container) {
    if (!container) return;
    if (cache.loaded) {
      container.innerHTML = renderView();
      startCountdownTick();
      return;
    }
    container.innerHTML = '<div class="section-head"><h2 class="stock-title">宏观日历 <span class="n">正在加载 FOMC · 非农 · CPI · PCE 官方数据…</span></h2></div><div class="card"><p class="muted" style="margin:0">数据加载中…</p></div>';
    loadAll().then(function () {
      if (isCalendarActive()) {
        var host = document.querySelector("#app");
        if (host) {
          host.innerHTML = renderView();
          startCountdownTick();
        }
      }
    }).catch(function (err) {
      var host = document.querySelector("#app");
      if (host && isCalendarActive()) {
        host.innerHTML = '<div class="error"><b>无法加载宏观日历数据</b><p class="secondary">' + esc(err && err.message ? err.message : "请稍后重试") + "</p></div>";
      }
    });
  }

  function rerenderIfActive() {
    if (isCalendarActive()) {
      var host = document.querySelector("#app");
      if (host) {
        host.innerHTML = renderView();
        startCountdownTick();
      }
    } else {
      stopTimers();
    }
  }

  document.addEventListener("stockdash:macroreloaded", function () {
    invalidateCache();
    if (isCalendarActive()) {
      var host = document.querySelector("#app");
      if (host) mount(host);
    }
  });

  function patchResultsBody() {
    if (!isCalendarActive()) return;
    var box = document.getElementById("mc-results-body");
    if (!box) { rerenderIfActive(); return; }
    var filtered = filterEvents(cache.events, ui);
    var upcoming = filtered.filter(function (e) { return !e.published; })
      .sort(function (a, b) { return evSortTs(a) - evSortTs(b); });
    var published = filtered.filter(function (e) { return e.published; })
      .sort(function (a, b) { return evSortTs(b) - evSortTs(a); });
    box.innerHTML = renderResultsBody(filtered, upcoming, published);
  }

  document.addEventListener("input", function (e) {
    if (!isCalendarActive()) return;
    if (e.target && e.target.id === "mc-search-input") {
      ui.query = e.target.value || "";
      patchResultsBody();
    }
  });

  document.addEventListener("change", function (e) {
    if (!isCalendarActive()) return;
    if (e.target && e.target.id === "mc-month-sel") {
      var val = e.target.value || "";
      if (/^\d{4}-\d{2}$/.test(val)) {
        ui.gridMonth = val;
        rerenderIfActive();
      }
    }
  });

  document.addEventListener("click", function (e) {
    var vw = e.target.closest && e.target.closest("[data-mc-view]");
    if (vw) {
      var m = vw.getAttribute("data-mc-view");
      if (m === "list" || m === "grid") {
        ui.viewMode = m;
        saveFoldState();
        rerenderIfActive();
      }
      return;
    }
    var mNav = e.target.closest && e.target.closest("[data-mc-month-nav]");
    if (mNav) {
      var delta = Number(mNav.getAttribute("data-mc-month-nav"));
      if (isFinite(delta) && delta !== 0) {
        ui.gridMonth = shiftYm(ui.gridMonth || beijingToday().slice(0, 7), delta);
        if (ui.year !== "ALL" && ui.gridMonth.slice(0, 4) !== ui.year) ui.year = "ALL";
        rerenderIfActive();
      }
      return;
    }
    if (e.target.closest && e.target.closest("[data-mc-month-today]")) {
      ui.gridMonth = beijingToday().slice(0, 7);
      if (ui.year !== "ALL" && ui.gridMonth.slice(0, 4) !== ui.year) ui.year = "ALL";
      rerenderIfActive();
      return;
    }
    if (e.target.closest && e.target.closest("[data-mc-only-wl]")) {
      ui.onlyWatchEarn = !ui.onlyWatchEarn;
      saveFoldState();
      rerenderIfActive();
      return;
    }
    if (e.target.closest && e.target.closest("[data-mc-clear-q]")) {
      ui.query = "";
      rerenderIfActive();
      return;
    }
    var y = e.target.closest && e.target.closest("[data-mc-year]");
    if (y) { ui.year = y.getAttribute("data-mc-year"); rerenderIfActive(); return; }
    var tp = e.target.closest && e.target.closest("[data-mc-type]");
    if (tp) { ui.type = tp.getAttribute("data-mc-type"); rerenderIfActive(); return; }
    var st = e.target.closest && e.target.closest("[data-mc-status]");
    if (st) { ui.status = st.getAttribute("data-mc-status"); rerenderIfActive(); return; }
    var fd = e.target.closest && e.target.closest("[data-mc-fold]");
    if (fd) {
      var which = fd.getAttribute("data-mc-fold");
      if (which === "upcoming") ui.foldUpcoming = !ui.foldUpcoming;
      else if (which === "published") ui.foldPublished = !ui.foldPublished;
      saveFoldState();
      rerenderIfActive();
      return;
    }
    var ics1 = e.target.closest && e.target.closest("[data-mc-ics]");
    if (ics1) { e.preventDefault(); exportSingleIcs(ics1.getAttribute("data-mc-ics")); return; }
    var icsB = e.target.closest && e.target.closest("[data-mc-ics-batch]");
    if (icsB) { e.preventDefault(); if (!icsB.disabled) exportBatchIcs(); return; }
    var mm = e.target.closest && e.target.closest("[data-mc-macro]");
    if (mm) {
      e.preventDefault();
      var sub = mm.getAttribute("data-mc-macro");
      var SDm = window.StockDash;
      closeModal();
      if (SDm && SDm.state && ["fomc", "nfp", "cpi", "pce"].indexOf(sub) >= 0) {
        if (SDm.markNav) SDm.markNav();
        SDm.state.tab = "macro";
        SDm.state.macroSub = sub;
        if (SDm.saveLayout) SDm.saveLayout();
        SDm.render();
        window.scrollTo({ top: 0, behavior: "auto" });
      }
      return;
    }
    var go = e.target.closest && e.target.closest("[data-mc-goto]");
    if (go) { e.preventDefault(); gotoStock(go.getAttribute("data-mc-goto")); return; }
    var op = e.target.closest && e.target.closest("[data-mc-open]");
    if (op) { openModal(op.getAttribute("data-mc-open")); return; }
  });

  document.addEventListener("keydown", function (e) {
    if (e.key !== "Enter" && e.key !== " ") return;
    var op = e.target.closest && e.target.closest("[data-mc-open]");
    if (op && op.tagName !== "BUTTON") {
      e.preventDefault();
      openModal(op.getAttribute("data-mc-open"));
    }
  });

  loadFoldState();

  window.StockDashHooks = window.StockDashHooks || {};
  window.StockDashHooks.renderMacro = mount;
  window.StockMacroCalendar = {
    mount: mount,
    loadAll: loadAll,
    reload: function () { invalidateCache(); return loadAll(true); },
    openModal: openModal,
    buildIcs: buildIcs,
    buildMonthGrid: buildMonthGrid,
    filterEvents: filterEvents,
    getState: function () { return { ui: ui, count: cache.events.length }; }
  };
})();
