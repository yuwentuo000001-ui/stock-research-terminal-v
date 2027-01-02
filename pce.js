/* 美国 PCE 通胀数据模块：全年时间线 + 多维筛选 + 发布卡片 + 详情弹窗。
   版式与交互与「美国 CPI 通胀数据」「美国非农数据（NFP）」「美联储 FOMC 会议」模块一致。
   数据：data/pce.json（由 scripts/update_pce.py 从 BEA 官方发布日程、BEA 官方 Personal Income and Outlays 新闻稿
   与 BEA 官方 NIPA 月度表 Table 2.8.4 / 2.8.7 / 2.8.11 生成；FRED 的 BEA 序列用于交叉核对）。 */
(function () {
  "use strict";
  var SD = window.StockDash;
  if (!SD) return;
  var H = window.StockDashHooks = window.StockDashHooks || {};
  var SCHED_URL = "https://www.bea.gov/news/schedule";
  var FULL_2026_URL = "https://www.bea.gov/news/schedule/full";
  var FULL_2027_URL = "https://www.bea.gov/news/schedule/next-year";
  var NIPA_XLSX_URL = "https://apps.bea.gov/national/Release/XLS/Survey/Section2All_xls.xlsx";
  var FRED_H = "https://fred.stlouisfed.org/series/PCEPI";
  var FRED_C = "https://fred.stlouisfed.org/series/PCEPILFE";

  var data = null, loading = null, reqSeq = 0;
  var ui = { year: "all", status: "all", kind: "all" };
  var modal = null, modalState = null, lastFocus = null;
  var LS_COLLAPSE = "stockDashboardPceCollapse";
  var collapsed = loadCollapse();
  function loadCollapse() {
    var c = { held: false, upcoming: false };
    try {
      var o = JSON.parse(localStorage.getItem(LS_COLLAPSE) || "null");
      if (o && typeof o === "object") { c.held = o.held === true; c.upcoming = o.upcoming === true; }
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
      var req = SD.fetchJson ? SD.fetchJson("data/pce.json", { force: !!force }) : fetch("data/pce.json", { cache: force ? "reload" : "no-cache" }).then(function (r) {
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
  function months(m) { return m.months || []; }
  function schedUrl(m) {
    // [FIX-B4] 原先写死 m.year === 2027 分支；优先从 data.scheduleMeta 按年份读取真实 BEA 日程 URL
    var sm = data && data.scheduleMeta;
    var yKey = m && m.year != null ? String(m.year) : "";
    if (sm && yKey && sm[yKey] && sm[yKey].url) return sm[yKey].url;
    var ys = data && Array.isArray(data.years) && data.years.length ? data.years : [];
    if (ys.length > 1 && m && m.year === ys[ys.length - 1]) return FULL_2027_URL;
    return FULL_2026_URL;
  }

  // 核心 PCE 水平分档：按 2026 年已公布各期核心 PCE 同比（BEA 最新修正值）的实际分布划分，三档互斥
  var BUCKETS = [
    ["low", "核心同比 <3.0%"],
    ["mid", "核心同比 3.0–3.1%"],
    ["high", "核心同比 ≥3.2%"]
  ];
  function bucketOf(m) {
    if (!isReleased(m) || nn(m.coreYoy)) return "";
    var v = m.coreYoy;
    return v < 3.0 ? "low" : v < 3.2 ? "mid" : "high";
  }
  function bucketLabel(b) { for (var i = 0; i < BUCKETS.length; i++) if (BUCKETS[i][0] === b) return BUCKETS[i][1]; return nn(b) || !b ? "" : b; }
  function bucketText(m) {
    var b = bucketOf(m);
    if (b) return bucketLabel(b);
    return isReleased(m) && nn(m.coreYoy) ? "同比未公布" : "";
  }

  // ------------------------------------------------------------ module html
  function moduleHtml() {
    return '<div class="fomc cpi pce" data-pce><p class="muted small" style="margin:0">正在加载美国 PCE 通胀数据…</p></div>';
  }

  function summaryHtml() {
    var nx = data.nextReleaseId ? byId(data.nextReleaseId) : null;
    var last = data.latestReleasedId ? byId(data.latestReleasedId) : null;
    var h = '<div class="fomc-summary">';
    if (last) {
      h += '<div class="fomc-sum-item"><span class="k">最新核心 PCE 同比（' + esc(last.refLabel) + '）</span><span class="v">' + esc(yoyText(last.coreYoy)) + "</span>" +
        '<span class="s">核心环比 ' + esc(sp(last.coreMom)) + " · 剔除食品与能源 · 美联储关注的通胀指标</span></div>";
      h += '<div class="fomc-sum-item"><span class="k">最新 PCE 物价指数同比（' + esc(last.refLabel) + '）</span><span class="v">' + esc(yoyText(last.headlineYoy)) + "</span>" +
        '<span class="s">环比 ' + esc(sp(last.headlineMom)) + " · " + esc(last.usDateText) + "公布</span></div>";
    }
    if (nx) {
      h += '<div class="fomc-sum-item"><span class="k">下次公布（' + esc(nx.refLabel) + '）</span><span class="v">' + esc(bjText(nx)) + '</span><span class="s">' + esc(usText(nx)) + " · " + esc(countdownText(nx)) + "</span></div>";
    }
    h += '<div class="fomc-sum-src muted small">来源：' + schedFootLinks() + ' · <a href="' + esc(NIPA_XLSX_URL) + '" target="_blank" rel="noopener noreferrer">BEA NIPA 月度数据表（Table 2.8.4 等）↗</a></div>';
    h += "</div>";
    return h;
  }

  function timelineHtml() {
    var years = ui.year === "all" ? data.years : [Number(ui.year)];
    var h = '<div class="fomc-tl-wrap"><div class="fomc-tl-head"><b>全年时间线</b><span class="muted small">点击节点定位到对应 PCE 卡片</span>' +
      '<span class="fomc-legend"><i class="lg cpi-lg-low"></i>核心同比 &lt;3.0% <i class="lg cpi-lg-mid"></i>3.0–3.1% <i class="lg cpi-lg-high"></i>≥3.2% <i class="lg lg-up"></i>未公布</span></div>';
    years.forEach(function (y) {
      var ms = data.releases.filter(function (m) { return m.year === y; });
      var relN = ms.filter(isReleased).length;
      // [FIX-H8] 对 JSON 中的年份 y 及节点 class 补齐 esc() 转义
      h += '<div class="fomc-tl-year"><div class="fomc-tl-label">' + esc(y) + ' 年<span class="muted small">已公布 ' + relN + " / " + ms.length + "</span></div>" +
        '<div class="fomc-tl" role="group" aria-label="' + esc(y) + ' 年 PCE 时间线">';
      ms.forEach(function (m) {
        var rel = isReleased(m);
        var cls = rel ? "held cpi-st-" + (bucketOf(m) || "na") : "upcoming";
        var nx = data.nextReleaseId === m.id ? " is-next" : "";
        var mon = Number(m.releaseDate.slice(5, 7)) + "月";
        var refs = (m.refMonths || []).map(function (r) { return r.month; }).join("、");
        h += '<button type="button" class="fomc-node ' + esc(cls) + nx + '" data-pce-node="' + esc(m.id) + '" title="' + esc(m.title + " · " + usText(m) + " · " + bjText(m)) + '">' +
          '<span class="nd-mon">' + mon + "</span>" +
          '<span class="nd-dot"></span>' +
          '<span class="nd-days">' + esc(m.releaseDate.slice(5).replace("-", "/")) + "</span>" +
          '<span class="nd-badge">' + (rel ? (nn(m.coreYoy) ? "同比未公布" : "核心 " + esc(sp(m.coreYoy))) : "未公布") + "</span>" +
          '<span class="nd-range"><span class="nd-rl">' + esc(refs) + '月数据</span><span class="nd-rl">' + (rel ? "核心环比 " + esc(sp(m.coreMom)) : "北京 " + esc(m.beijing.beijingDate.slice(5).replace("-", "/")) + " " + esc(m.beijing.beijingTime)) + "</span></span>" +
          "</button>";
      });
      h += "</div></div>";
    });
    h += '<div class="muted small fomc-tl-note">按公布年份归类：节点上方为公布月份，日期为美国公布日期（通常为美东 08:30）；节点下方标注数据所属月份（例如 2026 年 1 月 22 日公布的是 2025 年 10 月和 11 月数据，该期因联邦政府停摆合并发布）。核心同比 / 核心环比为 BEA 核心 PCE 物价指数（剔除食品与能源，季调）的 12 个月 / 月度变化，取 BEA 最新修正值。</div></div>';
    return h;
  }

  function filterGroup(label, key, opts) {
    return '<div class="fomc-fgroup"><span class="fomc-flabel">' + esc(label) + '</span><div class="filters">' + opts.map(function (o) {
      return '<button type="button" data-pce-filter="' + esc(key) + '" data-val="' + esc(o[0]) + '" aria-pressed="' + (ui[key] === o[0]) + '">' + esc(o[1]) + "</button>";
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
      filterGroup("核心 PCE 水平", "kind", [["all", "全部"]].concat(BUCKETS)) +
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
    var ms = months(m);
    if (ms.length > 1) {
      return '<div class="nfp-metrics cpi-metrics pce-metrics-multi">' + ms.map(function (x) {
        var v = x.latest;
        return '<span class="pce-mrow"><i>' + esc(x.refLabel) + "</i><b>核心同比 " + esc(yoyText(v.coreYoy)) + " · 核心环比 " + esc(sp(v.coreMom)) +
          " · PCE 同比 " + esc(yoyText(v.headlineYoy)) + " · PCE 环比 " + esc(sp(v.headlineMom)) + "</b></span>";
      }).join("") + "</div>";
    }
    return '<div class="nfp-metrics cpi-metrics">' +
      '<span><i>核心 PCE 同比</i><b>' + esc(yoyText(m.coreYoy)) + "</b></span>" +
      '<span><i>核心 PCE 环比</i><b>' + esc(sp(m.coreMom)) + "</b></span>" +
      '<span><i>PCE 同比</i><b>' + esc(yoyText(m.headlineYoy)) + "</b></span>" +
      '<span><i>PCE 环比</i><b>' + esc(sp(m.headlineMom)) + "</b></span>" +
      "</div>";
  }

  function cardHtml(m) {
    var nx = data.nextReleaseId === m.id ? '<span class="fomc-pill fomc-pill-next">下次公布</span>' : "";
    var dates = '<div class="fomc-dates"><div class="fomc-us">' + esc(m.title) + '</div><div class="fomc-bj">公布：' + esc(usText(m)) + " · " + esc(bjText(m)) + "</div></div>";
    if (isReleased(m)) {
      var b = bucketOf(m) || "na";
      var multi = months(m).length > 1;
      return '<button type="button" class="fomc-card held nfp-card cpi-card pce-card cpi-st-' + esc(b) + '" data-pce-card="' + esc(m.id) + '" id="pce-card-' + esc(m.id) + '">' +
        '<div class="fomc-top"><span class="fomc-badge fomc-b-held">已公布</span><span class="fomc-badge cpi-b-' + esc(b) + '">核心 PCE 同比 ' + esc(yoyText(m.coreYoy)) + "</span>" +
        '<span class="fomc-pill nfp-pill-ur">核心环比 ' + esc(sp(m.coreMom)) + "</span>" + (m.revised ? '<span class="fomc-pill pce-pill-rev">此后有修正</span>' : "") + "</div>" + dates +
        metricsHtml(m) +
        '<div class="fomc-core">' + esc(m.summaryZh || "") + "</div>" +
        '<div class="fomc-bottom"><span class="muted small">' + (multi ? "合并发布 " + months(m).length + " 个月 · " : "") + "核心 PCE 水平：" + esc(bucketText(m)) + ' · 基于 BEA 官方数据自动整理</span><span class="fomc-more">查看详情 →</span></div></button>';
    }
    return '<button type="button" class="fomc-card upcoming nfp-card cpi-card pce-card" data-pce-card="' + esc(m.id) + '" id="pce-card-' + esc(m.id) + '">' +
      '<div class="fomc-top"><span class="fomc-badge fomc-b-upcoming">未公布</span>' + nx +
      '<span class="fomc-count">' + esc(countdownText(m)) + "</span></div>" + dates +
      '<div class="fomc-pending">' + (isPending(m) ? "已到公布时间，官方数据待同步" : "暂时未公布数据") + "</div></button>";
  }

  function groups() {
    var list = data.releases.filter(match);
    return {
      all: list,
      held: list.filter(isReleased),
      upcoming: list.filter(function (m) { return !isReleased(m); })
    };
  }
  function collapseToolbarHtml(g) {
    var h = '<div class="cpi-collapse-bar" role="group" aria-label="折叠或展开 PCE 卡片">';
    [["held", "已公布", g.held.length], ["upcoming", "未公布", g.upcoming.length]].forEach(function (x) {
      if (!x[2]) return;
      var c = collapsed[x[0]];
      h += '<button type="button" class="cpi-collapse-btn' + (c ? " is-collapsed" : "") + '" data-pce-collapse="' + x[0] + '" aria-expanded="' + (!c) + '">' +
        '<span class="cpi-collapse-ico" aria-hidden="true">' + (c ? "▸" : "▾") + "</span>" +
        (c ? "一键展开" : "一键折叠") + x[1] + " (" + x[2] + ")</button>";
    });
    return h + "</div>";
  }
  function sectionHtml(key, title, items) {
    if (!items.length) return "";
    var c = collapsed[key];
    var h = '<section class="cpi-sec' + (c ? " is-collapsed" : "") + '" data-pce-sec="' + key + '">' +
      '<button type="button" class="cpi-sec-head" data-pce-collapse="' + key + '" aria-expanded="' + (!c) + '">' +
      '<span class="cpi-collapse-ico" aria-hidden="true">' + (c ? "▸" : "▾") + "</span>" +
      "<b>" + title + "（" + items.length + " 期）</b>" +
      '<span class="cpi-sec-act muted small">' + (c ? "展开" : "折叠") + "</span></button>";
    if (c) {
      h += '<button type="button" class="cpi-sec-folded" data-pce-collapse="' + key + '">' + (key === "held" ? "已折叠 " + items.length + " 期已公布数据 · 点击展开" : "已折叠 " + items.length + " 期未公布数据 · 点击展开") + "</button>";
    } else {
      h += '<div class="fomc-grid">' + items.map(cardHtml).join("") + "</div>";
    }
    return h + "</section>";
  }
  function cardsHtml() {
    var g = groups();
    var h = collapseToolbarHtml(g) + '<div class="fomc-count-line muted small">共 ' + g.all.length + " 期 PCE 报告（Personal Income and Outlays）</div>";
    if (!g.all.length) return h + '<p class="muted">当前筛选条件下没有 PCE 报告，可切换其他筛选。</p>';
    return h + sectionHtml("held", "已公布数据", g.held) + sectionHtml("upcoming", "未公布数据", g.upcoming);
  }
  function toggleCollapse(key, force) {
    if (key !== "held" && key !== "upcoming") return;
    collapsed[key] = typeof force === "boolean" ? force : !collapsed[key];
    saveCollapse();
    document.querySelectorAll("[data-pce]").forEach(function (box) { repaintCards(box); });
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
  function schedIaLinks() {
    var sm = data.scheduleMeta || {}, out = "";
    Object.keys(sm).sort().forEach(function (y) { if (sm[y] && sm[y].archiveUrl) out += iaLink(sm[y].archiveUrl, y + " 日程快照"); });
    return out;
  }
  function schedFootLinks() {
    var sm = data && data.scheduleMeta ? data.scheduleMeta : {};
    var ys = Object.keys(sm).sort();
    if (!ys.length) {
      var fallbackYs = data && Array.isArray(data.years) && data.years.length ? data.years.map(String) : ["2026", "2027"];
      return fallbackYs.map(function (y, idx) {
        var u = idx === 0 ? FULL_2026_URL : FULL_2027_URL;
        return '<a href="' + esc(safeUrl(u)) + '" target="_blank" rel="noopener noreferrer">' + esc(y) + " 年官方发布日程 ↗</a>";
      }).join(" · ");
    }
    return ys.map(function (y) {
      var u = (sm[y] && sm[y].url) || SCHED_URL;
      return '<a href="' + esc(safeUrl(u)) + '" target="_blank" rel="noopener noreferrer">' + esc(y) + " 年官方发布日程 ↗</a>";
    }).join(" · ");
  }
  function fredNote() {
    var f = data.fredCrossCheck || {};
    if (f.checked) return f.mismatches && f.mismatches.length ? "FRED（PCEPI / PCEPILFE）交叉核对发现差异：" + esc(f.mismatches.join("；")) + "。" : "已与 FRED 转载的 BEA 序列 PCEPI / PCEPILFE 逐月交叉核对，结果一致。";
    return "本次同步未能取得 FRED CSV（FRED 对自动访问偶发拒绝），未做 FRED 交叉核对；指数水平直接取自 BEA 官方 Table 2.8.4。";
  }
  var chartMode = "yoy";
  function chartHtml() {
    var MC = window.StockMacroCharts;
    return MC && typeof MC.renderPceChartCard === "function" ? '<div class="mch-slot">' + MC.renderPceChartCard(data.releases, chartMode) + "</div>" : "";
  }
  function paint(box) {
    var staleHtml = data.stale ? '<div class="stale-banner">数据截至 ' + esc(data.dataAsOf || (data.updatedAt || "").slice(0, 10) || "—") + '，本次自动更新失败，当前展示为历史缓存' + (data.lastError ? "（" + esc(data.lastError) + "）" : "") + "。</div>" : "";
    var iaNote = "";
    if (data.usedInternetArchive) {
      iaNote = '<div class="ia-disclosure">来源通道说明：因 bea.gov 网页端对自动抓取返回 403，本模块部分 BEA 页面通过 <b>Internet Archive 保存的 BEA 官方页面快照</b>解析' + schedIaLinks() + "。</div>";
    }
    box.innerHTML = staleHtml + summaryHtml() + chartHtml() + timelineHtml() + filtersHtml() + '<div class="fomc-cards pce-cards">' + cardsHtml() + "</div>" + iaNote +
      '<p class="note fomc-foot">数据来源：美国经济分析局 BEA ' + schedFootLinks() + '（Personal Income and Outlays）及各期 BEA 官方新闻稿；' +
      'PCE 与核心 PCE 价格指数水平来自 <a href="' + esc(NIPA_XLSX_URL) + '" target="_blank" rel="noopener noreferrer">BEA NIPA 月度表 Table 2.8.4 ↗</a>（DPCERG / DPCCRG，2017=100，季调）' +
      (data.nipaMeta && data.nipaMeta.published ? "，该表数据发布于 " + esc(data.nipaMeta.published) : "") + "；" +
      '<a href="' + esc(FRED_H) + '" target="_blank" rel="noopener noreferrer">FRED PCEPI ↗</a> / <a href="' + esc(FRED_C) + '" target="_blank" rel="noopener noreferrer">FRED PCEPILFE ↗</a>（美联储圣路易斯分行转载的 BEA 数据）用于交叉核对' +
      (data.usedInternetArchive ? "。bea.gov 网页经由 Internet Archive 官方页面快照" + schedIaLinks() : "") +
      "。同比、环比由 BEA 指数水平计算，并与 BEA Table 2.8.7 / 2.8.11 及各期新闻稿首次公布值核对；中文摘要基于 BEA 官方数据自动整理。" + fredNote() + (data.updatedAt ? " 同步于 " + esc(fmtBjTime(data.updatedAt)) + "。" : "") + "</p>";
  }
  function repaintCards(box) {
    var c = box.querySelector(".pce-cards");
    if (c) c.innerHTML = cardsHtml();
    box.querySelectorAll("[data-pce-filter]").forEach(function (b) {
      b.setAttribute("aria-pressed", String(ui[b.getAttribute("data-pce-filter")] === b.getAttribute("data-val")));
    });
  }

  // ------------------------------------------------------------ modal
  function ensureModal() {
    if (modal) return modal;
    modal = document.createElement("div");
    modal.className = "earn-modal fomc-modal nfp-modal cpi-modal pce-modal";
    modal.hidden = true;
    modal.innerHTML = '<div class="em-backdrop" data-pce-close></div>' +
      '<div class="em-dialog" role="dialog" aria-modal="true" aria-labelledby="pce-modal-title">' +
      '<div class="em-head"><div class="em-titles"><div class="em-company" id="pce-modal-title"></div><div class="em-sub" id="pce-modal-sub"></div></div>' +
      '<button type="button" class="em-close" data-pce-close aria-label="关闭">×</button></div>' +
      '<div class="em-tabs" role="tablist" id="pce-modal-tabs"></div>' +
      '<div class="em-body" id="pce-modal-body"></div></div>';
    document.body.appendChild(modal);
    return modal;
  }
  function linkBtn(label, url, primary) {
    if (!url) return "";
    return '<a class="btn' + (primary ? " em-btn-primary" : "") + '" href="' + esc(safeUrl(url)) + '" target="_blank" rel="noopener noreferrer">' + esc(label) + " ↗</a>";
  }
  var KEYS = [["coreYoy", "核心 PCE 同比（12 个月）", true], ["coreMom", "核心 PCE 环比（季调）", false],
    ["headlineYoy", "PCE 物价指数同比（12 个月）", true], ["headlineMom", "PCE 物价指数环比（季调）", false]];
  function cmpCell(x, key, isYoy) {
    var f = isYoy ? yoyText : sp;
    var cur = x.latest ? x.latest[key] : null;
    var ini = x.initial ? x.initial[key] : null;
    if (nn(ini) && nn(cur)) return isYoy ? "未公布" : "—";
    if (nn(x.initial)) return "BEA 最新值 " + f(cur) + "（新闻稿首次公布值未能解析）";
    if (!nn(ini) && !nn(cur) && Math.abs(ini - cur) < 0.05) return f(cur) + "（与首次公布一致）";
    return "首次公布 " + (nn(ini) ? "未列出" : f(ini)) + " · BEA 最新修正 " + (nn(cur) ? "未公布" : f(cur));
  }
  function monthBlock(x, multi) {
    var L = x.indexLevels || {};
    var h = '<div class="fomc-decision pce-month">' + (multi ? '<div class="fomc-top"><b>' + esc(x.refLabel) + "数据</b></div>" : "") +
      '<div class="fomc-dec-grid nfp-dec-grid">' +
      KEYS.map(function (k) { return '<div><span class="k">' + k[1] + "</span><b>" + esc(cmpCell(x, k[0], k[2])) + "</b></div>"; }).join("") +
      '<div><span class="k">PCE 价格指数（季调，2017=100）</span><b>' + esc(nn(L.headline) ? "—" : lvl(L.headline) + "（上月 " + lvl(L.headlinePrev) + " · 上年同月 " + lvl(L.headlineYearAgo) + "）") + "</b></div>" +
      '<div><span class="k">核心 PCE 价格指数（季调，2017=100）</span><b>' + esc(nn(L.core) ? "—" : lvl(L.core) + "（上月 " + lvl(L.corePrev) + " · 上年同月 " + lvl(L.coreYearAgo) + "）") + "</b></div>" +
      "</div></div>";
    return h;
  }
  function releasedZh(m) {
    var b = bucketOf(m) || "na";
    var ms = months(m);
    var h = (m.stale ? '<div class="stale-banner">本次 BEA 数据抓取失败，当前展示为历史缓存' + (m.lastError ? "（" + esc(m.lastError) + "）" : "") + "。</div>" : "") +
      '<div class="fomc-decision"><div class="fomc-top"><span class="fomc-badge fomc-b-held">已公布</span><span class="fomc-badge cpi-b-' + esc(b) + '">核心 PCE 同比 ' + esc(yoyText(m.coreYoy)) + "</span>" +
      '<span class="fomc-pill nfp-pill-ur">核心环比 ' + esc(sp(m.coreMom)) + '</span><span class="muted small">核心 PCE 水平：' + esc(bucketText(m)) + "</span></div>" +
      '<div class="em-summary">' + esc(m.summaryZh || "") + "</div></div>";
    h += ms.map(function (x) { return monthBlock(x, ms.length > 1); }).join("");
    h += '<section class="em-sec"><h4>中文核心要点<span class="muted small">（基于 BEA 官方数据自动整理）</span></h4><dl class="fomc-takeaways">' +
      (m.takeawaysZh || []).map(function (t) { return "<dt>" + esc(t.topic) + "</dt><dd>" + esc(t.text) + "</dd>"; }).join("") +
      "</dl></section>";
    if (m.releaseNotesEn && m.releaseNotesEn.length) {
      h += '<section class="em-sec"><h4>BEA 新闻稿特别说明<span class="muted small">（英文原文）</span></h4>' + m.releaseNotesEn.map(function (p) { return '<p class="small" lang="en">' + esc(p) + "</p>"; }).join("") + "</section>";
    }
    if (m.archiveSnapshotUrl) {
      h += '<div class="ia-disclosure">来源说明：本期英文新闻稿因 bea.gov 网页端返回 403，经由 <b>Internet Archive 保存的 BEA 官方页面快照</b>解析' + iaLink(m.archiveSnapshotUrl, "查看快照") + "；指数水平直接取自 BEA 官方 NIPA 数据表。</div>";
    }
    var anyRev = ms.some(function (x) { return x.revised; });
    h += '<p class="muted small">说明：「首次公布」为 BEA 本期新闻稿正文公布的数值；「BEA 最新修正」由 BEA NIPA Table 2.8.4 最新指数计算，并与 Table 2.8.7（环比）、Table 2.8.11（同比）核对' +
      (ms.some(function (x) { return x.beaTableDiffers && x.beaTableDiffers.length; }) ? "（存在差异）" : "（一致）") +
      (anyRev ? "。BEA 此后修正了部分数值，已并列展示。" : "。本期最新值与首次公布值一致。") + "</p>";
    h += '<div class="em-actions">' + linkBtn("BEA 官方新闻稿", m.releaseUrl, true) +
      (m.archiveSnapshotUrl ? linkBtn("Internet Archive 官方快照", m.archiveSnapshotUrl) : "") +
      linkBtn("BEA NIPA 数据表（XLSX）", NIPA_XLSX_URL) + linkBtn("BEA 发布日程", schedUrl(m)) + "</div>";
    return h;
  }
  function englishText(m) { return (m.excerptEn || []).join("\n\n"); }
  function releasedEn(m) {
    var h = '<div class="em-en-title" lang="en">' + esc(m.releaseTitleEn || m.title) + " — released " + esc(m.releaseDate) + "</div>";
    h += '<p class="muted small" lang="en">' + esc(m.embargoEn || "") + ". Excerpt: official BEA news release text" + (m.archiveSnapshotUrl ? " (via Internet Archive snapshot of the official bea.gov page)" : "") + ".</p>";
    h += '<div class="fomc-en" lang="en">' + (m.excerptEn || []).map(function (p, i) {
      return i === 0 ? "" : "<p>" + esc(p) + "</p>";
    }).join("") + "</div>";
    h += '<div class="table-wrap"><table class="em-table em-meta"><tbody>' +
      '<tr><td>官方新闻稿</td><td class="em-url" lang="en">' + esc(m.releaseUrl || "—") + "</td></tr>" +
      (m.archiveSnapshotUrl ? '<tr><td>Internet Archive 快照</td><td class="em-url" lang="en">' + esc(m.archiveSnapshotUrl) + "</td></tr>" : "") +
      (m.histXlsxUrl ? '<tr><td>Historical Comparisons（XLSX）</td><td class="em-url" lang="en">' + esc(m.histXlsxUrl) + "</td></tr>" : "") +
      '<tr><td>BEA NIPA 数据表</td><td class="em-url" lang="en">' + esc(NIPA_XLSX_URL) + "</td></tr>" +
      '<tr><td>发布日程</td><td class="em-url" lang="en">' + esc(schedUrl(m)) + "</td></tr>" +
      "</tbody></table></div>";
    h += '<div class="em-actions">' + linkBtn("打开 BEA 官方英文新闻稿", m.releaseUrl, true) + (m.archiveSnapshotUrl ? linkBtn("Internet Archive 官方快照", m.archiveSnapshotUrl) : "") +
      linkBtn("Historical Comparisons", m.histXlsxUrl) + linkBtn("PDF 全文", m.pdfUrl) + linkBtn("BEA 发布日程", schedUrl(m)) +
      '<button type="button" class="btn" data-pce-copy>复制英文原文</button>' +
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
      '<p class="muted small" lang="en">BEA schedule: ' + esc(m.scheduleTitle || "") + "</p>" +
      '<div class="em-actions">' + linkBtn("BEA " + m.year + " 年官方发布日程", schedUrl(m), true) + linkBtn("BEA Release Schedule", SCHED_URL) + schedIaLinksFor(m) + "</div>";
  }
  function schedIaLinksFor(m) {
    var sm = (data.scheduleMeta || {})[String(m.year)];
    return sm && sm.archiveUrl ? linkBtn("Internet Archive 日程快照", sm.archiveUrl) : "";
  }
  function renderModal() {
    if (!modalState) return;
    var m = byId(modalState.id);
    if (!m) return;
    modal.querySelector("#pce-modal-title").textContent = "美国 PCE · " + m.title;
    modal.querySelector("#pce-modal-sub").textContent = "公布：" + usText(m) + " · " + bjText(m) + (isReleased(m) ? " · 核心 PCE 同比 " + yoyText(m.coreYoy) + " · 核心环比 " + sp(m.coreMom) : " · 未公布");
    var tabs = modal.querySelector("#pce-modal-tabs");
    var body = modal.querySelector("#pce-modal-body");
    if (isReleased(m)) {
      tabs.hidden = false;
      tabs.innerHTML = [["zh", "中文核心要点"], ["en", "英文原文摘录（附官网原件链接）"]].map(function (t) {
        return '<button type="button" role="tab" data-pce-tab="' + t[0] + '" aria-selected="' + (modalState.tab === t[0]) + '">' + t[1] + "</button>";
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
    var card = document.getElementById("pce-card-" + id);
    if (!card) return false;
    card.scrollIntoView({ behavior: "smooth", block: "center" });
    card.classList.remove("fomc-flash");
    void card.offsetWidth;
    card.classList.add("fomc-flash");
    setTimeout(function () { card.classList.remove("fomc-flash"); }, 1800);
    return true;
  }

  document.addEventListener("click", function (e) {
    var t = e.target.closest && e.target.closest("[data-pce-filter],[data-pce-card],[data-pce-node],[data-pce-close],[data-pce-tab],[data-pce-copy],[data-pce-collapse],[data-mch-pce-mode]");
    if (!t) return;
    if (t.hasAttribute("data-mch-pce-mode")) {
      var nextM = t.getAttribute("data-mch-pce-mode");
      if (nextM === "yoy" || nextM === "mom") {
        chartMode = nextM;
        var slot = t.closest("[data-pce]");
        var ch = slot && slot.querySelector(".mch-slot");
        if (ch && data) ch.outerHTML = chartHtml();
      }
      return;
    }
    if (t.hasAttribute("data-pce-close")) { closeModal(); return; }
    if (t.hasAttribute("data-pce-tab")) { if (modalState) { modalState.tab = t.getAttribute("data-pce-tab"); renderModal(); } return; }
    if (t.hasAttribute("data-pce-copy")) { if (modalState) { var mm = byId(modalState.id); if (mm) copyText(englishText(mm), modal.querySelector(".em-copy-status")); } return; }
    if (t.hasAttribute("data-pce-collapse")) { toggleCollapse(t.getAttribute("data-pce-collapse")); return; }
    if (t.hasAttribute("data-pce-filter")) {
      ui[t.getAttribute("data-pce-filter")] = t.getAttribute("data-val");
      var box = t.closest("[data-pce]");
      if (!box) return;
      if (t.getAttribute("data-pce-filter") === "year") paint(box);
      else repaintCards(box);
      return;
    }
    var id = t.getAttribute("data-pce-card") || t.getAttribute("data-pce-node");
    var m = byId(id);
    if (!m) return;
    if (t.hasAttribute("data-pce-node")) {
      var host = t.closest("[data-pce]");
      if (!match(m) && host) {
        if (ui.year !== "all" && String(m.year) !== ui.year) ui.year = "all";
        ui.status = "all"; ui.kind = "all";
        paint(host);
      }
      var grp = isReleased(m) ? "held" : "upcoming";
      if (collapsed[grp]) {
        collapsed[grp] = false;
        saveCollapse();
        document.querySelectorAll("[data-pce]").forEach(function (box) { repaintCards(box); });
      }
      highlight(id);
      document.querySelectorAll(".fomc-node.is-active[data-pce-node]").forEach(function (n) { n.classList.remove("is-active"); });
      var allNodes = (host || document).querySelectorAll("[data-pce-node]");
      for (var ni = 0; ni < allNodes.length; ni++) {
        if (allNodes[ni].getAttribute("data-pce-node") === String(id)) { allNodes[ni].classList.add("is-active"); break; }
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
    if (m === "pce") return moduleHtml();
    return prevModule ? prevModule(m, s) : "";
  };
  var prevAfter = H.afterRender;
  H.afterRender = function (s, info) {
    if (prevAfter) prevAfter(s, info);
    var boxes = document.querySelectorAll("[data-pce]");
    if (!boxes.length) return;
    load().then(function () {
      for (var i = 0; i < boxes.length; i++) if (boxes[i].isConnected) paint(boxes[i]);
    }, function (err) {
      for (var i = 0; i < boxes.length; i++) if (boxes[i].isConnected) boxes[i].innerHTML = '<div class="search-note">无法加载 data/pce.json（' + esc(err.message) + '）。可直接查看 <a href="' + esc(SCHED_URL) + '" target="_blank" rel="noopener noreferrer">BEA 官方发布日程 ↗</a>。</div>';
    });
  };

  window.StockPce = { reload: function () { data = null; loading = null; return load(true); }, open: openModal, close: closeModal, ui: ui, getData: function () { return data; } };
})();
