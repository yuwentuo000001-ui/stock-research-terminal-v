/* 美国 CPI 通胀数据模块：全年时间线 + 多维筛选 + 发布卡片 + 详情弹窗。
   版式与交互与「美国非农数据（NFP）」「美联储 FOMC 会议」模块一致。
   数据：data/cpi.json（由 scripts/update_cpi.py 从 BLS 公共数据 API、bls.gov 官方发布日程与官方新闻稿生成）。 */
(function () {
  "use strict";
  var SD = window.StockDash;
  if (!SD) return;
  var H = window.StockDashHooks = window.StockDashHooks || {};
  var SCHED_URL = "https://www.bls.gov/schedule/news_release/cpi.htm";
  var ARCH_URL = "https://www.bls.gov/bls/news-release/cpi.htm";
  var API_URL = "https://api.bls.gov/publicAPI/v1/timeseries/data/";

  var data = null, loading = null, reqSeq = 0;
  var ui = { year: "all", status: "all", kind: "all" };
  var modal = null, modalState = null, lastFocus = null;
  var LS_COLLAPSE = "stockDashboardCpiCollapse";
  var collapsed = loadCollapse();
  function loadCollapse() {
    var c = { released: false, upcoming: false };
    try {
      var o = JSON.parse(localStorage.getItem(LS_COLLAPSE) || "null");
      if (o && typeof o === "object") { c.released = o.released === true; c.upcoming = o.upcoming === true; }
    } catch (e) {}
    return c;
  }
  function saveCollapse() {
    try { localStorage.setItem(LS_COLLAPSE, JSON.stringify(collapsed)); } catch (e) {}
  }

  function esc(s) { return SD.esc(s); }
  function safeUrl(u) { return SD.safeUrl ? SD.safeUrl(u) : (/^https?:\/\//i.test(u || "") ? u : "#"); }
  function translateUrl(u) {
    if (SD.translateUrl) return SD.translateUrl(u, "en");
    var s = safeUrl(u);
    return s === "#" ? "#" : "https://translate.google.com/translate?sl=en&tl=zh-CN&u=" + encodeURIComponent(s);
  }
  function nn(v) { return v === null || v === undefined; }

  function load(force) {
    if (data && !force) return Promise.resolve(data);
    if (!loading || force) {
      var mySeq = ++reqSeq;
      var req = SD.fetchJson ? SD.fetchJson("data/cpi.json", { force: !!force }) : fetch("data/cpi.json", { cache: force ? "reload" : "no-cache" }).then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      });
      loading = req.then(function (d) {
        if (mySeq === reqSeq) data = d;
        return data || d;
      }, function (e) {
        if (mySeq === reqSeq) loading = null;
        throw e;
      });
    }
    return loading;
  }

  function byId(id) {
    if (!data) return null;
    for (var i = 0; i < data.releases.length; i++) if (data.releases[i].id === id) return data.releases[i];
    return null;
  }
  function releaseMs(m) { return new Date(m.beijing.beijingIso).getTime(); }
  function isReleased(m) { return m.status === "released"; }
  function isPending(m) { return !isReleased(m) && releaseMs(m) <= Date.now(); }

  function bjToday() {
    if (SD.bjToday) return SD.bjToday();
    return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  }
  function daysUntil(m) {
    var a = Date.parse(bjToday() + "T00:00:00Z"), b = Date.parse(m.beijing.beijingDate + "T00:00:00Z");
    return Math.round((b - a) / 86400000);
  }
  function countdownText(m) {
    if (isReleased(m)) return "";
    if (isPending(m)) return "数据待发布";
    var d = daysUntil(m);
    if (!isFinite(d)) return "待定";
    if (d <= 0) return "今天公布";
    if (d === 1) return "明天公布";
    return "还有 " + d + " 天";
  }
  function slash(d) { return String(d || "").replace(/-/g, "/"); }
  function bjText(m) { return "北京时间 " + slash(m.beijing.beijingDate) + " " + m.beijing.beijingTime; }
  function usText(m) { return "美国 " + m.usDateText + " 美东 " + (m.releaseTimeEt || "08:30") + " " + (m.beijing.usTimeZone || ""); }
  function sign(v) { return v > 0 ? "+" : v < 0 ? "−" : ""; }
  function sp(v) { return nn(v) ? "—" : sign(v) + Math.abs(v).toFixed(1) + "%"; }
  function yoyText(v) { return nn(v) ? "未公布" : sp(v); }
  function lvl(v) { return nn(v) ? "—" : Number(v).toFixed(3); }

  // 通胀水平分档：按 2026 年已公布 CPI 同比的实际分布划分，三档互斥
  var BUCKETS = [
    ["low", "同比 <3.0%"],
    ["mid", "同比 3.0–3.6%"],
    ["high", "同比 ≥3.7%"]
  ];
  function bucketOf(m) {
    if (!isReleased(m) || nn(m.headlineYoy)) return "";
    var v = m.headlineYoy;
    return v < 3.0 ? "low" : v < 3.7 ? "mid" : "high";
  }
  function bucketLabel(b) { for (var i = 0; i < BUCKETS.length; i++) if (BUCKETS[i][0] === b) return BUCKETS[i][1]; return nn(b) || !b ? "" : b; }
  function bucketText(m) {
    var b = bucketOf(m);
    if (b) return bucketLabel(b);
    return isReleased(m) && nn(m.headlineYoy) ? "同比未公布" : "";
  }

  // ------------------------------------------------------------ module html
  function moduleHtml() {
    return '<div class="fomc cpi" data-cpi><p class="muted small" style="margin:0">正在加载美国 CPI 通胀数据…</p></div>';
  }

  function summaryHtml() {
    var nx = data.nextReleaseId ? byId(data.nextReleaseId) : null;
    var last = data.latestReleasedId ? byId(data.latestReleasedId) : null;
    var h = '<div class="fomc-summary">';
    if (last) {
      h += '<div class="fomc-sum-item"><span class="k">最新 CPI 同比（' + esc(last.refLabel) + '）</span><span class="v">' + esc(yoyText(last.headlineYoy)) + "</span>" +
        '<span class="s">环比 ' + esc(sp(last.headlineMom)) + " · " + esc(last.usDateText) + "公布</span></div>";
      h += '<div class="fomc-sum-item"><span class="k">核心 CPI 同比（' + esc(last.refLabel) + '）</span><span class="v">' + esc(yoyText(last.coreYoy)) + "</span>" +
        '<span class="s">核心环比 ' + esc(sp(last.coreMom)) + " · 剔除食品与能源</span></div>";
    }
    if (nx) {
      h += '<div class="fomc-sum-item"><span class="k">下次公布（' + esc(nx.refLabel) + '）</span><span class="v">' + esc(bjText(nx)) + '</span><span class="s">' + esc(usText(nx)) + " · " + esc(countdownText(nx)) + "</span></div>";
    }
    h += '<div class="fomc-sum-src muted small">来源：<a href="' + esc(API_URL) + '" target="_blank" rel="noopener noreferrer">BLS 公共数据 API ↗</a> · <a href="' + esc(SCHED_URL) + '" target="_blank" rel="noopener noreferrer">BLS CPI 官方发布日程 ↗</a> · <a href="' + esc(ARCH_URL) + '" target="_blank" rel="noopener noreferrer">BLS CPI 新闻稿存档 ↗</a></div>';
    h += "</div>";
    return h;
  }

  function timelineHtml() {
    var years = ui.year === "all" ? data.years : [Number(ui.year)];
    var h = '<div class="fomc-tl-wrap"><div class="fomc-tl-head"><b>全年时间线</b><span class="muted small">点击节点定位到对应 CPI 卡片</span>' +
      '<span class="fomc-legend"><i class="lg cpi-lg-low"></i>同比 &lt;3.0% <i class="lg cpi-lg-mid"></i>3.0–3.6% <i class="lg cpi-lg-high"></i>≥3.7% <i class="lg cpi-lg-na"></i>同比未公布 <i class="lg lg-up"></i>未公布</span></div>';
    years.forEach(function (y) {
      var ms = data.releases.filter(function (m) { return m.year === y; });
      var relN = ms.filter(isReleased).length;
      // [FIX-H8] 对 JSON 中的年份 y 及节点 class 补齐 esc() 转义
      h += '<div class="fomc-tl-year"><div class="fomc-tl-label">' + esc(y) + ' 年<span class="muted small">已公布 ' + relN + " / " + ms.length + "</span></div>" +
        '<div class="fomc-tl" role="group" aria-label="' + esc(y) + ' 年 CPI 时间线">';
      ms.forEach(function (m) {
        var rel = isReleased(m);
        var cls = rel ? "held cpi-st-" + (bucketOf(m) || "na") : "upcoming";
        var nx = data.nextReleaseId === m.id ? " is-next" : "";
        var mon = Number(m.releaseDate.slice(5, 7)) + "月";
        h += '<button type="button" class="fomc-node ' + esc(cls) + nx + '" data-cpi-node="' + esc(m.id) + '" title="' + esc(m.title + " · " + usText(m) + " · " + bjText(m)) + '">' +
          '<span class="nd-mon">' + mon + "</span>" +
          '<span class="nd-dot"></span>' +
          '<span class="nd-days">' + esc(m.releaseDate.slice(5).replace("-", "/")) + "</span>" +
          '<span class="nd-badge">' + (rel ? (nn(m.headlineYoy) ? "同比未公布" : "同比 " + esc(sp(m.headlineYoy))) : "未公布") + "</span>" +
          '<span class="nd-range"><span class="nd-rl">' + esc(m.refMonth) + '月数据</span><span class="nd-rl">' + (rel ? "环比 " + esc(sp(m.headlineMom)) : "北京 " + esc(m.beijing.beijingDate.slice(5).replace("-", "/")) + " " + esc(m.beijing.beijingTime)) + "</span></span>" +
          "</button>";
      });
      h += "</div></div>";
    });
    h += '<div class="muted small fomc-tl-note">按公布年份归类：节点上方为公布月份，日期为美国公布日期（美东 08:30）；节点下方标注数据所属月份（例如 2026 年 1 月公布的是 2025 年 12 月 CPI）。同比为 CPI-U 全部项目 12 个月变化（未季调），环比为季调后月度变化。</div></div>';
    return h;
  }

  function filterGroup(label, key, opts) {
    return '<div class="fomc-fgroup"><span class="fomc-flabel">' + esc(label) + '</span><div class="filters">' + opts.map(function (o) {
      return '<button type="button" data-cpi-filter="' + esc(key) + '" data-val="' + esc(o[0]) + '" aria-pressed="' + (ui[key] === o[0]) + '">' + esc(o[1]) + "</button>";
    }).join("") + "</div></div>";
  }
  function yearOptions() {
    var ys = (data && Array.isArray(data.years) && data.years.length) ? data.years.slice() : [];
    if (!ys.length && data && Array.isArray(data.releases)) {
      data.releases.forEach(function (m) { if (m && m.year && ys.indexOf(m.year) < 0) ys.push(m.year); });
      ys.sort();
    }
    if (!ys.length) ys = [2026, 2027];
    return [["all", "全部"]].concat(ys.map(function (y) { return [String(y), y + " 年"]; }));
  }
  function filtersHtml() {
    return '<div class="fomc-filters">' +
      filterGroup("年份", "year", yearOptions()) +
      filterGroup("状态", "status", [["all", "全部"], ["released", "已公布"], ["upcoming", "未公布"]]) +
      filterGroup("通胀水平", "kind", [["all", "全部"]].concat(BUCKETS)) +
      "</div>";
  }

  function match(m) {
    if (ui.year !== "all" && String(m.year) !== ui.year) return false;
    if (ui.status === "released" && !isReleased(m)) return false;
    if (ui.status === "upcoming" && isReleased(m)) return false;
    if (ui.kind !== "all") return bucketOf(m) === ui.kind;
    return true;
  }

  function metricsHtml(m) {
    return '<div class="nfp-metrics cpi-metrics">' +
      '<span><i>CPI 同比</i><b>' + esc(yoyText(m.headlineYoy)) + "</b></span>" +
      '<span><i>CPI 环比</i><b>' + esc(sp(m.headlineMom)) + "</b></span>" +
      '<span><i>核心同比</i><b>' + esc(yoyText(m.coreYoy)) + "</b></span>" +
      '<span><i>核心环比</i><b>' + esc(sp(m.coreMom)) + "</b></span>" +
      "</div>";
  }

  function cardHtml(m) {
    var nx = data.nextReleaseId === m.id ? '<span class="fomc-pill fomc-pill-next">下次公布</span>' : "";
    var dates = '<div class="fomc-dates"><div class="fomc-us">' + esc(m.title) + '</div><div class="fomc-bj">公布：' + esc(usText(m)) + " · " + esc(bjText(m)) + "</div></div>";
    if (isReleased(m)) {
      var b = bucketOf(m) || "na";
      return '<button type="button" class="fomc-card held nfp-card cpi-card cpi-st-' + esc(b) + '" data-cpi-card="' + esc(m.id) + '" id="cpi-card-' + esc(m.id) + '">' +
        '<div class="fomc-top"><span class="fomc-badge fomc-b-held">已公布</span><span class="fomc-badge cpi-b-' + esc(b) + '">CPI 同比 ' + esc(yoyText(m.headlineYoy)) + "</span>" +
        '<span class="fomc-pill nfp-pill-ur">环比 ' + esc(sp(m.headlineMom)) + "</span></div>" + dates +
        metricsHtml(m) +
        '<div class="fomc-core">' + esc(m.summaryZh || "") + "</div>" +
        '<div class="fomc-bottom"><span class="muted small">通胀水平：' + esc(bucketText(m)) + ' · 基于 BLS 官方数据自动整理</span><span class="fomc-more">查看详情 →</span></div></button>';
    }
    return '<button type="button" class="fomc-card upcoming nfp-card cpi-card" data-cpi-card="' + esc(m.id) + '" id="cpi-card-' + esc(m.id) + '">' +
      '<div class="fomc-top"><span class="fomc-badge fomc-b-upcoming">未公布</span>' + nx +
      '<span class="fomc-count">' + esc(countdownText(m)) + "</span></div>" + dates +
      '<div class="fomc-pending">' + (isPending(m) ? "已到公布时间，官方数据待同步" : "暂时未公布数据") + "</div></button>";
  }

  function groups() {
    var list = data.releases.filter(match);
    return {
      all: list,
      released: list.filter(isReleased),
      upcoming: list.filter(function (m) { return !isReleased(m); })
    };
  }
  function collapseToolbarHtml(g) {
    var h = '<div class="cpi-collapse-bar" role="group" aria-label="折叠或展开 CPI 卡片">';
    [["released", "已公布", g.released.length], ["upcoming", "未公布", g.upcoming.length]].forEach(function (x) {
      if (!x[2]) return;
      var c = collapsed[x[0]];
      h += '<button type="button" class="cpi-collapse-btn' + (c ? " is-collapsed" : "") + '" data-cpi-collapse="' + x[0] + '" aria-expanded="' + (!c) + '">' +
        '<span class="cpi-collapse-ico" aria-hidden="true">' + (c ? "▸" : "▾") + "</span>" +
        (c ? "一键展开" : "一键折叠") + x[1] + " (" + x[2] + ")</button>";
    });
    return h + "</div>";
  }
  function sectionHtml(key, title, items) {
    if (!items.length) return "";
    var c = collapsed[key];
    var h = '<section class="cpi-sec' + (c ? " is-collapsed" : "") + '" data-cpi-sec="' + key + '">' +
      '<button type="button" class="cpi-sec-head" data-cpi-collapse="' + key + '" aria-expanded="' + (!c) + '">' +
      '<span class="cpi-collapse-ico" aria-hidden="true">' + (c ? "▸" : "▾") + "</span>" +
      "<b>" + title + "（" + items.length + " 期）</b>" +
      '<span class="cpi-sec-act muted small">' + (c ? "展开" : "折叠") + "</span></button>";
    if (c) {
      h += '<button type="button" class="cpi-sec-folded" data-cpi-collapse="' + key + '">已折叠 ' + items.length + " 期" + title.replace("数据", "") + "数据 · 点击展开</button>";
    } else {
      h += '<div class="fomc-grid">' + items.map(cardHtml).join("") + "</div>";
    }
    return h + "</section>";
  }
  function cardsHtml() {
    var g = groups();
    var h = collapseToolbarHtml(g) + '<div class="fomc-count-line muted small">共 ' + g.all.length + " 期 CPI 报告</div>";
    if (!g.all.length) return h + '<p class="muted">当前筛选条件下没有 CPI 报告，可切换其他筛选。</p>';
    return h + sectionHtml("released", "已公布数据", g.released) + sectionHtml("upcoming", "未公布数据", g.upcoming);
  }
  function toggleCollapse(key, force) {
    if (key !== "released" && key !== "upcoming") return;
    collapsed[key] = typeof force === "boolean" ? force : !collapsed[key];
    saveCollapse();
    document.querySelectorAll("[data-cpi]").forEach(function (box) { repaintCards(box); });
  }

  function fmtBjTime(iso) {
    if (!iso) return "";
    if (SD.fmtBjTime) {
      var s = SD.fmtBjTime(iso);
      return /^\d{4}-\d{2}-\d{2}\s/.test(s) ? s + " UTC+8" : s;
    }
    return String(iso);
  }
  function iaLink(url, label) {
    return url ? '（<a href="' + esc(safeUrl(url)) + '" target="_blank" rel="noopener noreferrer">' + esc(label) + " ↗</a>）" : "";
  }
  var chartMode = "yoy";
  function chartHtml() {
    var MC = window.StockMacroCharts;
    return MC && typeof MC.renderCpiChartCard === "function" ? '<div class="mch-slot">' + MC.renderCpiChartCard(data.releases, chartMode) + "</div>" : "";
  }
  function paint(box) {
    var staleHtml = data.stale ? '<div class="stale-banner">数据截至 ' + esc(data.dataAsOf || (data.updatedAt || "").slice(0, 10) || "—") + '，本次自动更新失败，当前展示为历史缓存' + (data.lastError ? "（" + esc(data.lastError) + "）" : "") + "。</div>" : "";
    var iaNote = "";
    if (data.usedInternetArchive) {
      iaNote = '<div class="ia-disclosure">来源通道说明：因 bls.gov 网页端对自动抓取返回 403，本模块的 CPI 新闻稿正文与发布日程通过 <b>Internet Archive 保存的 BLS 官方页面快照</b>解析' +
        iaLink(data.scheduleArchiveUrl, "Internet Archive 日程快照") +
        '；CPI 指数水平与据此计算的同比、环比直连 <a href="' + esc(API_URL) + '" target="_blank" rel="noopener noreferrer">BLS 官方公共数据 API ↗</a> 获取。</div>';
    }
    box.innerHTML = staleHtml + summaryHtml() + chartHtml() + timelineHtml() + filtersHtml() + '<div class="fomc-cards cpi-cards">' + cardsHtml() + "</div>" + iaNote +
      '<p class="note fomc-foot">数据来源：<a href="' + esc(API_URL) + '" target="_blank" rel="noopener noreferrer">BLS Public Data API（api.bls.gov）↗</a>：CUSR0000SA0 / CUUR0000SA0（CPI-U 全部项目，季调 / 未季调）、CUSR0000SA0L1E / CUUR0000SA0L1E（核心 CPI）；' +
      '<a href="' + esc(safeUrl(SCHED_URL)) + '" target="_blank" rel="noopener noreferrer">BLS CPI 官方发布日程 ↗</a> · <a href="' + esc(safeUrl(ARCH_URL)) + '" target="_blank" rel="noopener noreferrer">CPI 新闻稿存档 ↗</a>' +
      (data.usedInternetArchive ? "（bls.gov 网页经由 Internet Archive 官方页面快照" + iaLink(data.scheduleArchiveUrl, "日程快照") + "）" : "") +
      "。同比、环比由 BLS 指数水平计算并与各期新闻稿 Table A 核对；中文摘要基于 BLS 官方数据自动整理。" + (data.updatedAt ? "同步于 " + esc(fmtBjTime(data.updatedAt)) + "。" : "") + "</p>";
  }
  function repaintCards(box) {
    var c = box.querySelector(".cpi-cards");
    if (c) c.innerHTML = cardsHtml();
    box.querySelectorAll("[data-cpi-filter]").forEach(function (b) {
      b.setAttribute("aria-pressed", String(ui[b.getAttribute("data-cpi-filter")] === b.getAttribute("data-val")));
    });
  }

  // ------------------------------------------------------------ modal
  function ensureModal() {
    if (modal) return modal;
    modal = document.createElement("div");
    modal.className = "earn-modal fomc-modal nfp-modal cpi-modal";
    modal.hidden = true;
    modal.innerHTML = '<div class="em-backdrop" data-cpi-close></div>' +
      '<div class="em-dialog" role="dialog" aria-modal="true" aria-labelledby="cpi-modal-title">' +
      '<div class="em-head"><div class="em-titles"><div class="em-company" id="cpi-modal-title"></div><div class="em-sub" id="cpi-modal-sub"></div></div>' +
      '<button type="button" class="em-close" data-cpi-close aria-label="关闭">×</button></div>' +
      '<div class="em-tabs" role="tablist" id="cpi-modal-tabs"></div>' +
      '<div class="em-body" id="cpi-modal-body"></div></div>';
    document.body.appendChild(modal);
    return modal;
  }
  function linkBtn(label, url, primary) {
    if (!url) return "";
    return '<a class="btn' + (primary ? " em-btn-primary" : "") + '" href="' + esc(safeUrl(url)) + '" target="_blank" rel="noopener noreferrer">' + esc(label) + " ↗</a>";
  }
  function pair(cur, prev) {
    if (nn(cur)) return "—";
    return lvl(cur) + (nn(prev) ? "" : "（对比 " + lvl(prev) + "）");
  }
  function initCell(m, key, isYoy) {
    var ri = m.releaseInitial;
    var cur = m[key];
    var f = isYoy ? yoyText : sp;
    if (!ri) return f(cur);
    var ini = ri[key];
    if (nn(ini) && nn(cur)) return isYoy ? "未公布" : "—";
    if (!nn(ini) && !nn(cur) && Math.abs(ini - cur) < 0.05) return f(cur) + "（与新闻稿首次公布一致）";
    return "新闻稿首次公布 " + (nn(ini) ? "未列出" : f(ini)) + " · BLS API 当前值 " + (nn(cur) ? "未公布" : f(cur));
  }
  function releasedZh(m) {
    var b = bucketOf(m) || "na";
    var L = m.indexLevels || {};
    var h = (m.stale ? '<div class="stale-banner">本次 BLS 数据抓取失败，当前展示为历史缓存' + (m.lastError ? "（" + esc(m.lastError) + "）" : "") + "。</div>" : "") +
      '<div class="fomc-decision"><div class="fomc-top"><span class="fomc-badge fomc-b-held">已公布</span><span class="fomc-badge cpi-b-' + esc(b) + '">CPI 同比 ' + esc(yoyText(m.headlineYoy)) + "</span>" +
      '<span class="fomc-pill nfp-pill-ur">环比 ' + esc(sp(m.headlineMom)) + '</span><span class="muted small">通胀水平：' + esc(bucketText(m)) + "</span></div>" +
      '<div class="fomc-dec-grid nfp-dec-grid">' +
      '<div><span class="k">CPI 同比（12 个月）</span><b>' + esc(initCell(m, "headlineYoy", true)) + "</b></div>" +
      '<div><span class="k">CPI 环比（季调）</span><b>' + esc(initCell(m, "headlineMom", false)) + "</b></div>" +
      '<div><span class="k">核心 CPI 同比</span><b>' + esc(initCell(m, "coreYoy", true)) + "</b></div>" +
      '<div><span class="k">核心 CPI 环比（季调）</span><b>' + esc(initCell(m, "coreMom", false)) + "</b></div>" +
      '<div><span class="k">CPI-U 指数（季调）</span><b>' + esc(pair(L.allSa, L.allSaPrev)) + "</b></div>" +
      '<div><span class="k">CPI-U 指数（未季调）</span><b>' + esc(nn(L.allNsa) ? "—" : lvl(L.allNsa) + "（上年同月 " + (nn(L.allNsaYearAgo) ? "BLS 无数据" : lvl(L.allNsaYearAgo)) + "）") + "</b></div>" +
      '<div><span class="k">核心 CPI 指数（季调）</span><b>' + esc(pair(L.coreSa, L.coreSaPrev)) + "</b></div>" +
      '<div><span class="k">核心 CPI 指数（未季调）</span><b>' + esc(nn(L.coreNsa) ? "—" : lvl(L.coreNsa) + "（上年同月 " + (nn(L.coreNsaYearAgo) ? "BLS 无数据" : lvl(L.coreNsaYearAgo)) + "）") + "</b></div>" +
      "</div>" +
      '<div class="em-summary">' + esc(m.summaryZh || "") + "</div></div>";
    h += '<section class="em-sec"><h4>中文核心要点<span class="muted small">（基于 BLS 官方数据自动整理）</span></h4><dl class="fomc-takeaways">' +
      (m.takeawaysZh || []).map(function (t) { return "<dt>" + esc(t.topic) + "</dt><dd" + (/英文/.test(t.topic) ? ' lang="en"' : "") + ">" + esc(t.text) + "</dd>"; }).join("") +
      "</dl></section>";
    if (m.yoyUnavailableApiNote) h += '<p class="muted small" lang="en">BLS API: ' + esc(m.yoyUnavailableApiNote) + "</p>";
    if (m.archiveSnapshotUrl) {
      h += '<div class="ia-disclosure">来源说明：本期英文新闻稿因 bls.gov 网页端返回 403，经由 <b>Internet Archive 保存的 BLS 官方页面快照</b>解析' + iaLink(m.archiveSnapshotUrl, "查看快照") + '；指数水平与同比、环比直连 BLS 官方公共数据 API。</div>';
    }
    h += '<p class="muted small">说明：环比由季调指数计算，同比由未季调指数计算，并与本期 BLS 新闻稿 Table A 的首次公布值核对' + (m.apiDiffersFromRelease ? "；本期存在差异，已并列展示。" : "；本期两者一致。") + "</p>";
    h += '<div class="em-actions">' + linkBtn("BLS 官方新闻稿", m.releaseUrl, true) +
      (m.archiveSnapshotUrl ? linkBtn("Internet Archive 官方快照", m.archiveSnapshotUrl) : "") +
      linkBtn("BLS CPI 发布日程", SCHED_URL) + linkBtn("BLS CPI 新闻稿存档", ARCH_URL) + "</div>";
    return h;
  }
  function englishText(m) { return (m.excerptEn || []).join("\n\n"); }
  function releasedEn(m) {
    var h = '<div class="em-en-title" lang="en">' + esc((m.excerptEn && m.excerptEn[0]) || m.title) + " — released " + esc(m.releaseDate) + "</div>";
    h += '<p class="muted small" lang="en">Transmission embargoed until 8:30 a.m. (ET) on the release date. Excerpt: official BLS news release text' + (m.archiveSnapshotUrl ? " (via Internet Archive snapshot of the official bls.gov page)" : "") + ".</p>";
    h += '<div class="fomc-en" lang="en">' + (m.excerptEn || []).map(function (p, i) {
      return i === 0 ? "" : "<p>" + esc(p) + "</p>";
    }).join("") + "</div>";
    h += '<div class="table-wrap"><table class="em-table em-meta"><tbody>' +
      '<tr><td>官方新闻稿</td><td class="em-url" lang="en">' + esc(m.releaseUrl || "—") + "</td></tr>" +
      (m.archiveSnapshotUrl ? '<tr><td>Internet Archive 快照</td><td class="em-url" lang="en">' + esc(m.archiveSnapshotUrl) + "</td></tr>" : "") +
      '<tr><td>发布日程</td><td class="em-url" lang="en">' + esc(SCHED_URL) + "</td></tr>" +
      "</tbody></table></div>";
    h += '<div class="em-actions">' + linkBtn("打开 BLS 官方英文新闻稿", m.releaseUrl, true) + (m.archiveSnapshotUrl ? linkBtn("Internet Archive 官方快照", m.archiveSnapshotUrl) : "") + linkBtn("BLS CPI 发布日程", SCHED_URL) +
      '<button type="button" class="btn" data-cpi-copy>复制英文原文</button>' +
      (m.releaseUrl ? '<a class="btn" href="' + esc(translateUrl(m.releaseUrl)) + '" target="_blank" rel="noopener noreferrer">网页全文中译 ↗</a>' : "") +
      '<span class="em-copy-status muted small" aria-live="polite"></span></div>';
    return h;
  }
  function upcomingHtml(m) {
    var d = daysUntil(m);
    return '<div class="fomc-decision"><div class="fomc-top"><span class="fomc-badge fomc-b-upcoming">未公布</span><span class="fomc-count">' + esc(countdownText(m)) + "</span></div>" +
      '<div class="fomc-dec-grid">' +
      '<div><span class="k">数据所属月份</span><b>' + esc(m.refLabel) + "</b></div>" +
      '<div><span class="k">美国公布时间</span><b>' + esc(m.releaseDate) + " " + esc(m.releaseTimeEt || "08:30") + " " + esc(m.beijing.usTimeZone || "") + "</b></div>" +
      '<div><span class="k">北京公布时间</span><b>' + esc(slash(m.beijing.beijingDate) + " " + m.beijing.beijingTime) + "</b></div>" +
      '<div><span class="k">倒计时</span><b>' + esc(isPending(m) ? "数据待发布" : !isFinite(d) ? "待定" : d <= 0 ? "今天" : d + " 天") + "</b></div>" +
      "</div>" +
      '<div class="fomc-pending fomc-pending-lg">' + (isPending(m) ? "已到公布时间，官方数据待同步" : "暂时未公布数据") + "</div></div>" +
      '<div class="em-actions">' + linkBtn("BLS CPI 官方发布日程", SCHED_URL, true) + (data.scheduleArchiveUrl ? linkBtn("Internet Archive 日程快照", data.scheduleArchiveUrl) : "") + "</div>";
  }
  function renderModal() {
    if (!modalState) return;
    var m = byId(modalState.id);
    if (!m) return;
    modal.querySelector("#cpi-modal-title").textContent = "美国 CPI · " + m.title;
    modal.querySelector("#cpi-modal-sub").textContent = "公布：" + usText(m) + " · " + bjText(m) + (isReleased(m) ? " · CPI 同比 " + yoyText(m.headlineYoy) + " · 环比 " + sp(m.headlineMom) : " · 未公布");
    var tabs = modal.querySelector("#cpi-modal-tabs");
    var body = modal.querySelector("#cpi-modal-body");
    if (isReleased(m)) {
      tabs.hidden = false;
      tabs.innerHTML = [["zh", "中文核心要点"], ["en", "英文原文摘录（附官网原件链接）"]].map(function (t) {
        return '<button type="button" role="tab" data-cpi-tab="' + t[0] + '" aria-selected="' + (modalState.tab === t[0]) + '">' + t[1] + "</button>";
      }).join("");
      body.innerHTML = modalState.tab === "en" ? releasedEn(m) : releasedZh(m);
    } else {
      tabs.hidden = true;
      tabs.innerHTML = "";
      body.innerHTML = upcomingHtml(m);
    }
    body.scrollTop = 0;
  }
  function openModal(id, tab) {
    if (!byId(id)) return;
    ensureModal();
    lastFocus = document.activeElement;
    modalState = { id: id, tab: tab || "zh" };
    renderModal();
    modal.hidden = false;
    document.documentElement.classList.add("earn-lock");
    var c = modal.querySelector(".em-close");
    if (c) c.focus();
  }
  function closeModal() {
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    modalState = null;
    if (!document.querySelector(".earn-modal:not([hidden])")) document.documentElement.classList.remove("earn-lock");
    if (lastFocus && lastFocus.focus) try { lastFocus.focus(); } catch (e) {}
  }
  function copyText(text, statusEl) {
    function done(ok) { if (statusEl) { statusEl.textContent = ok ? "已复制" : "复制失败，请手动选择复制"; setTimeout(function () { statusEl.textContent = ""; }, 2500); } }
    if (SD.copyText) { SD.copyText(text).then(done); return; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); });
    } else done(false);
  }

  function highlight(id) {
    var card = document.getElementById("cpi-card-" + id);
    if (!card) return false;
    card.scrollIntoView({ behavior: "smooth", block: "center" });
    card.classList.remove("fomc-flash");
    void card.offsetWidth;
    card.classList.add("fomc-flash");
    setTimeout(function () { card.classList.remove("fomc-flash"); }, 1800);
    return true;
  }

  document.addEventListener("click", function (e) {
    var t = e.target.closest && e.target.closest("[data-cpi-filter],[data-cpi-card],[data-cpi-node],[data-cpi-close],[data-cpi-tab],[data-cpi-copy],[data-cpi-collapse],[data-mch-cpi-mode]");
    if (!t) return;
    if (t.hasAttribute("data-mch-cpi-mode")) {
      var nextM = t.getAttribute("data-mch-cpi-mode");
      if (nextM === "yoy" || nextM === "mom") {
        chartMode = nextM;
        var slot = t.closest("[data-cpi]");
        var ch = slot && slot.querySelector(".mch-slot");
        if (ch && data) ch.outerHTML = chartHtml();
      }
      return;
    }
    if (t.hasAttribute("data-cpi-close")) { closeModal(); return; }
    if (t.hasAttribute("data-cpi-tab")) { if (modalState) { modalState.tab = t.getAttribute("data-cpi-tab"); renderModal(); } return; }
    if (t.hasAttribute("data-cpi-copy")) { if (modalState) { var mm = byId(modalState.id); if (mm) copyText(englishText(mm), modal.querySelector(".em-copy-status")); } return; }
    if (t.hasAttribute("data-cpi-collapse")) { toggleCollapse(t.getAttribute("data-cpi-collapse")); return; }
    if (t.hasAttribute("data-cpi-filter")) {
      ui[t.getAttribute("data-cpi-filter")] = t.getAttribute("data-val");
      var box = t.closest("[data-cpi]");
      if (!box) return;
      if (t.getAttribute("data-cpi-filter") === "year") paint(box);
      else repaintCards(box);
      return;
    }
    var id = t.getAttribute("data-cpi-card") || t.getAttribute("data-cpi-node");
    var m = byId(id);
    if (!m) return;
    if (t.hasAttribute("data-cpi-node")) {
      var host = t.closest("[data-cpi]");
      if (!match(m) && host) {
        if (ui.year !== "all" && String(m.year) !== ui.year) ui.year = "all";
        ui.status = "all"; ui.kind = "all";
        paint(host);
      }
      var grp = isReleased(m) ? "released" : "upcoming";
      if (collapsed[grp]) {
        collapsed[grp] = false;
        saveCollapse();
        document.querySelectorAll("[data-cpi]").forEach(function (box) { repaintCards(box); });
      }
      highlight(id);
      document.querySelectorAll(".fomc-node.is-active[data-cpi-node]").forEach(function (n) { n.classList.remove("is-active"); });
      var allNodes = (host || document).querySelectorAll("[data-cpi-node]");
      for (var ni = 0; ni < allNodes.length; ni++) {
        if (allNodes[ni].getAttribute("data-cpi-node") === String(id)) { allNodes[ni].classList.add("is-active"); break; }
      }
      return;
    }
    openModal(id);
  });
  document.addEventListener("keydown", function (e) {
    if (!modal || modal.hidden) return;
    if (SD.handleModalKeydown) {
      if (e.key === "Escape") e.preventDefault();
      SD.handleModalKeydown(modal, e, closeModal);
    } else if (e.key === "Escape") {
      e.preventDefault(); closeModal();
    }
  });

  // ------------------------------------------------------------ hooks
  var prevModule = H.moduleHtml;
  H.moduleHtml = function (m, s) {
    if (m === "cpi") return moduleHtml();
    return prevModule ? prevModule(m, s) : "";
  };
  var prevAfter = H.afterRender;
  H.afterRender = function (s, info) {
    if (prevAfter) prevAfter(s, info);
    var boxes = document.querySelectorAll("[data-cpi]");
    if (!boxes.length) return;
    load().then(function () {
      for (var i = 0; i < boxes.length; i++) if (boxes[i].isConnected) paint(boxes[i]);
    }, function (err) {
      for (var i = 0; i < boxes.length; i++) if (boxes[i].isConnected) boxes[i].innerHTML = '<div class="search-note">无法加载 data/cpi.json（' + esc(err.message) + '）。可直接查看 <a href="' + esc(SCHED_URL) + '" target="_blank" rel="noopener noreferrer">BLS CPI 官方发布日程 ↗</a>。</div>';
    });
  };

  window.StockCpi = { reload: function () { data = null; loading = null; return load(true); }, open: openModal, close: closeModal, ui: ui, getData: function () { return data; } };
})();
