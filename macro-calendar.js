/* 统一宏观日历 —— 聚合美联储 FOMC、美国非农 NFP、美国 CPI、美国 PCE 官方日程与数据 */
(function () {
  "use strict";

  var LS_FOLD = "stockdash.macroCal.fold.v1";
  var TYPE_META = {
    FOMC: { key: "FOMC", short: "FOMC", label: "美联储 FOMC", cls: "mc-t-fomc", upcomingText: "暂时未开启会议", pubTag: "已召开", upTag: "未召开" },
    NFP:  { key: "NFP",  short: "NFP",  label: "非农 NFP",    cls: "mc-t-nfp",  upcomingText: "暂时未公布",     pubTag: "已公布", upTag: "即将公布" },
    CPI:  { key: "CPI",  short: "CPI",  label: "美国 CPI",    cls: "mc-t-cpi",  upcomingText: "暂时未公布",     pubTag: "已公布", upTag: "即将公布" },
    PCE:  { key: "PCE",  short: "PCE",  label: "美国 PCE",    cls: "mc-t-pce",  upcomingText: "暂时未公布",     pubTag: "已公布", upTag: "即将公布" }
  };

  var cache = {
    loading: null,
    loaded: false,
    error: null,
    events: [],
    byId: {},
    sources: []
  };

  var ui = {
    year: "ALL",    // "ALL" | "2026" | "2027"
    type: "ALL",    // "ALL" | "FOMC" | "NFP" | "CPI" | "PCE"
    status: "ALL",  // "ALL" | "upcoming" | "published"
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
  function safeUrl(u) { return /^https?:\/\//i.test(u || "") ? u : ""; }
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
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    try {
      var s = new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai",
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", hour12: false
      }).format(d);
      return s.replace(/\//g, "-") + " UTC+8";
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
    } catch (e) {}
  }
  function saveFoldState() {
    try {
      localStorage.setItem(LS_FOLD, JSON.stringify({
        foldUpcoming: ui.foldUpcoming,
        foldPublished: ui.foldPublished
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

      return {
        id: m.id,
        type: "FOMC",
        year: Number(m.year) || Number(String(bj.beijingDate || "").slice(0, 4)),
        beijingDate: bj.beijingDate || m.decisionDate || "",
        beijingTime: bj.beijingTime || "",
        beijingIso: bj.beijingIso || "",
        usDateText: m.usDateText || m.decisionDate || "",
        usTimeText: m.releaseTimeEt || (bj.usTimeZone ? "2:00 p.m. " + bj.usTimeZone : ""),
        ts: bj.beijingIso ? Date.parse(bj.beijingIso) : NaN,
        monthKey: String(bj.beijingDate || m.decisionDate || "").slice(0, 7),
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

      return {
        id: r.id,
        type: "NFP",
        year: Number(r.year) || Number(String(bj.beijingDate || "").slice(0, 4)),
        beijingDate: bj.beijingDate || r.releaseDate || "",
        beijingTime: bj.beijingTime || "",
        beijingIso: bj.beijingIso || "",
        usDateText: r.usDateText || r.releaseDate || "",
        usTimeText: r.releaseTimeEt ? (r.releaseTimeEt + " " + (bj.usTimeZone || "ET")) : "",
        ts: bj.beijingIso ? Date.parse(bj.beijingIso) : NaN,
        monthKey: String(bj.beijingDate || r.releaseDate || "").slice(0, 7),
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

      return {
        id: r.id,
        type: "CPI",
        year: Number(r.year) || Number(String(bj.beijingDate || "").slice(0, 4)),
        beijingDate: bj.beijingDate || r.releaseDate || "",
        beijingTime: bj.beijingTime || "",
        beijingIso: bj.beijingIso || "",
        usDateText: r.usDateText || r.releaseDate || "",
        usTimeText: r.releaseTimeEt ? (r.releaseTimeEt + " " + (bj.usTimeZone || "ET")) : "",
        ts: bj.beijingIso ? Date.parse(bj.beijingIso) : NaN,
        monthKey: String(bj.beijingDate || r.releaseDate || "").slice(0, 7),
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

      return {
        id: r.id,
        type: "PCE",
        year: Number(r.year) || Number(String(bj.beijingDate || "").slice(0, 4)),
        beijingDate: bj.beijingDate || r.releaseDate || "",
        beijingTime: bj.beijingTime || "",
        beijingIso: bj.beijingIso || "",
        usDateText: r.usDateText || r.releaseDate || "",
        usTimeText: r.releaseTimeEt ? (r.releaseTimeEt + " " + (bj.usTimeZone || "ET")) : "",
        ts: bj.beijingIso ? Date.parse(bj.beijingIso) : NaN,
        monthKey: String(bj.beijingDate || r.releaseDate || "").slice(0, 7),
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

  function fetchJson(path) {
    return fetch(path, { cache: "no-cache" }).then(function (r) {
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

  function loadAll() {
    if (cache.loaded) return Promise.resolve(cache);
    if (cache.loading) return cache.loading;
    // 使用 allSettled：任一数据源加载失败时，其余数据源照常展示
    cache.loading = Promise.allSettled(SOURCE_DEFS.map(function (d) { return fetchJson(d.path); })).then(function (res) {
      var list = [];
      var failed = [];
      cache.sources = [];
      res.forEach(function (r, i) {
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
      if (failed.length === SOURCE_DEFS.length) {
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

  function nextUpcomingList() {
    var now = Date.now();
    var up = cache.events
      .filter(function (e) { return !e.published; })
      .sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
    // 只取尚未到公布时间的事件：当前事件到点后自动顺延到下一项
    return up.filter(function (e) { return isNum(e.ts) && e.ts > now; });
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
    var chips = list.slice(1, 4);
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
            '<span class="mc-next-date">' + esc(fmtSlashDate(ev.beijingDate).slice(5)) + (ev.beijingTime ? " " + esc(ev.beijingTime) : "") + "</span>" +
            '<span class="mc-next-title">' + esc(ev.title.replace(/^美国\s+|^美联储\s+/, "")) + "</span>" +
            "</button>";
        }).join("") +
        "</div></div>";
    }
    h += "</section>";
    return h;
  }

  function renderCard(ev) {
    var tm = TYPE_META[ev.type];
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

  function renderView() {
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

    var filtered = cache.events.filter(function (e) {
      if (ui.year !== "ALL" && String(e.year) !== ui.year) return false;
      if (ui.type !== "ALL" && e.type !== ui.type) return false;
      if (ui.status === "upcoming" && e.published) return false;
      if (ui.status === "published" && !e.published) return false;
      return true;
    });

    var upcoming = filtered.filter(function (e) { return !e.published; })
      .sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
    var published = filtered.filter(function (e) { return e.published; })
      .sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });

    var h = '<div class="section-head">' +
      '<h2 class="stock-title">宏观日历 <span class="n">美联储 FOMC · 非农 NFP · 美国 CPI · 美国 PCE（北京时间 UTC+8）</span></h2>' +
      "</div>";

    if (cache.failedSources && cache.failedSources.length) {
      h += '<div class="mc-load-warn" role="status">部分数据源加载失败：' + esc(cache.failedSources.join("、")) + '，其余数据源已正常显示。请稍后刷新重试。</div>';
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
          [["ALL", "全部", ""], ["FOMC", "美联储 FOMC", "mc-t-fomc"], ["NFP", "非农 NFP", "mc-t-nfp"], ["CPI", "美国 CPI", "mc-t-cpi"], ["PCE", "美国 PCE", "mc-t-pce"]].map(function (o) {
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
          (ui.status !== "published" ? '<button type="button" class="btn mc-fold-btn" data-mc-fold="upcoming" aria-expanded="' + (!ui.foldUpcoming) + '">' + (ui.foldUpcoming ? "展开未公布" : "折叠未公布") + " (" + upcoming.length + ")</button>" : "") +
          (ui.status !== "upcoming" ? '<button type="button" class="btn mc-fold-btn" data-mc-fold="published" aria-expanded="' + (!ui.foldPublished) + '">' + (ui.foldPublished ? "展开已公布" : "折叠已公布") + " (" + published.length + ")</button>" : "") +
        "</div>" +
      "</div>" +
    "</div>";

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
    modalEl.setAttribute("role", "dialog");
    modalEl.setAttribute("aria-modal", "true");
    document.body.appendChild(modalEl);
    modalEl.addEventListener("click", function (e) {
      if (e.target.hasAttribute("data-mc-close") || e.target.closest("[data-mc-close]")) closeModal();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && modalEl && !modalEl.hidden) closeModal();
    });
    return modalEl;
  }

  function openModal(id) {
    var ev = cache.byId[id];
    if (!ev) return;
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
    if (ev.links && ev.links.length) {
      body += '<div class="em-actions">' + ev.links.map(function (lk) {
        return '<a class="btn' + (lk.primary ? " em-btn-primary" : "") + '" href="' + esc(lk.url) + '" target="_blank" rel="noopener noreferrer">' + esc(lk.label) + " ↗</a>";
      }).join("") + "</div>";
    }

    m.innerHTML = '<div class="em-backdrop" data-mc-close></div>' +
      '<div class="em-dialog">' +
        '<div class="em-head">' +
          '<div class="em-titles">' +
            '<div class="em-company"><span class="mc-badge ' + tm.cls + '" style="margin-right:8px;vertical-align:middle">' + esc(tm.short) + "</span>" + esc(ev.title) + "</div>" +
            '<div class="em-sub">' + esc(fmtSlashDate(ev.beijingDate)) + (ev.beijingTime ? " " + esc(ev.beijingTime) : "") + " 北京时间（UTC+8） · " + esc(ev.sourceName) + "</div>" +
          "</div>" +
          '<button type="button" class="em-close" data-mc-close aria-label="关闭">×</button>' +
        "</div>" +
        '<div class="em-body">' + body + "</div>" +
      "</div>";
    m.hidden = false;
    document.documentElement.classList.add("earn-lock");
  }

  function closeModal() {
    if (!modalEl) return;
    modalEl.hidden = true;
    document.documentElement.classList.remove("earn-lock");
  }

  function startCountdownTick() {
    if (countdownTimer) clearInterval(countdownTimer);
    countdownTimer = setInterval(function () {
      var el = document.querySelector("[data-mc-countdown]");
      if (!el) { clearInterval(countdownTimer); countdownTimer = null; return; }
      var shownId = el.getAttribute("data-mc-next-id") || "";
      var list = nextUpcomingList();
      var nextId = list.length ? list[0].id : "";
      if (nextId !== shownId) {
        // 当前事件已到公布时间：重新评估并自动切换到下一项
        rerenderIfActive();
        return;
      }
      var ts = Number(el.getAttribute("data-mc-countdown"));
      if (isFinite(ts) && el.getAttribute("data-mc-countdown") !== "") el.textContent = fmtCountdown(ts);
    }, 1000);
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
      var SD = window.StockDash;
      if (SD && SD.state && SD.state.view === "MACRO") {
        var host = document.querySelector("#app");
        if (host) {
          host.innerHTML = renderView();
          startCountdownTick();
        }
      }
    }).catch(function (err) {
      var host = document.querySelector("#app");
      if (host && window.StockDash && window.StockDash.state.view === "MACRO") {
        host.innerHTML = '<div class="error"><b>无法加载宏观日历数据</b><p class="secondary">' + esc(err && err.message ? err.message : "请稍后重试") + "</p></div>";
      }
    });
  }

  function rerenderIfActive() {
    var SD = window.StockDash;
    if (SD && SD.state && SD.state.view === "MACRO") {
      var host = document.querySelector("#app");
      if (host) {
        host.innerHTML = renderView();
        startCountdownTick();
      }
    }
  }

  document.addEventListener("click", function (e) {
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
    openModal: openModal,
    getState: function () { return { ui: ui, count: cache.events.length }; }
  };
})();
