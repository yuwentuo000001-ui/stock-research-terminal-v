/* 美联储 FOMC 会议模块：全年时间线 + 多维筛选 + 会议卡片 + 详情弹窗。
   数据：data/fomc.json（由 scripts/update_fomc.py 从 federalreserve.gov 官方日程与声明生成）。 */
(function () {
  "use strict";
  var SD = window.StockDash;
  if (!SD) return;
  var H = window.StockDashHooks = window.StockDashHooks || {};
  var CAL_URL = "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm";

  var data = null, loading = null, reqSeq = 0;
  var ui = { year: "all", status: "all", kind: "all" };
  var modal = null, modalState = null, lastFocus = null;
  var LS_COLLAPSE = "stockDashboardFomcCollapse";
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
  function actionKey(m) {
    var a = m && m.action;
    return (a === "hold" || a === "hike" || a === "cut") ? a : "hold";
  }

  function load(force) {
    if (data && !force) return Promise.resolve(data);
    if (!loading || force) {
      var mySeq = ++reqSeq;
      var req = SD.fetchJson ? SD.fetchJson("data/fomc.json", { force: !!force }) : fetch("data/fomc.json", { cache: force ? "reload" : "no-cache" }).then(function (r) {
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
    for (var i = 0; i < data.meetings.length; i++) if (data.meetings[i].id === id) return data.meetings[i];
    return null;
  }
  function announceMs(m) { return new Date(m.beijing.beijingIso).getTime(); }
  function isHeld(m) { return m.status === "held"; }
  // 已过决议公布时间但官方声明尚未入库
  function isPending(m) { return !isHeld(m) && announceMs(m) <= Date.now(); }

  function bjToday() {
    if (SD.bjToday) return SD.bjToday();
    return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  }
  function daysUntil(m) {
    var a = Date.parse(bjToday() + "T00:00:00Z"), b = Date.parse(m.beijing.beijingDate + "T00:00:00Z");
    return Math.round((b - a) / 86400000);
  }
  function countdownText(m) {
    if (isHeld(m)) return "";
    if (isPending(m)) return "声明待发布";
    var d = daysUntil(m);
    if (!isFinite(d)) return "待定";
    if (d <= 0) return "今天公布决议";
    if (d === 1) return "明天公布决议";
    return "还有 " + d + " 天";
  }
  function slash(d) { return String(d || "").replace(/-/g, "/"); }
  function bjText(m) { return "北京时间 " + slash(m.beijing.beijingDate) + " " + m.beijing.beijingTime; }
  function usText(m) {
    return "美国时间 " + m.usDateText.replace(/^\d+ 年 /, "") + "（" + m.year + "）· 决议 " + m.decisionDate.slice(5).replace("-", "/") + " 美东 14:00 " + (m.beijing.usTimeZone || "");
  }
  function actionLabel(m) {
    // [FIX-B4] 原先 Math.abs(m.changeBp || 25) 在 changeBp 缺失时会静默补 25bp；改为仅在数值有效时显示基点
    var hasBp = typeof m.changeBp === "number" && isFinite(m.changeBp) && m.changeBp !== 0;
    if (m.action === "hike") return hasBp ? "加息 " + Math.abs(m.changeBp) + "bp" : "加息";
    if (m.action === "cut") return hasBp ? "降息 " + Math.abs(m.changeBp) + "bp" : "降息";
    return "维持不变";
  }
  function voteText(m) { return m.vote ? m.vote.for + " 比 " + m.vote.against : "—"; }

  // ------------------------------------------------------------ module html
  function moduleHtml() {
    return '<div class="fomc" data-fomc><p class="muted small" style="margin:0">正在加载美联储 FOMC 会议数据…</p></div>';
  }

  function summaryHtml() {
    var nx = data.nextMeetingId ? byId(data.nextMeetingId) : null;
    var last = data.lastHeldMeetingId ? byId(data.lastHeldMeetingId) : null;
    var h = '<div class="fomc-summary">';
    h += '<div class="fomc-sum-item"><span class="k">当前联邦基金利率</span><span class="v">' + esc(data.currentTargetRange || "—") + "</span>" +
      (last ? '<span class="s">最近一次：' + esc(last.decisionDate.slice(0, 4) + "/" + last.decisionDate.slice(5).replace("-", "/")) + " " + esc(actionLabel(last)) + "</span>" : "") + "</div>";
    if (nx) {
      h += '<div class="fomc-sum-item"><span class="k">下次会议</span><span class="v">' + esc(nx.usDateText) + '</span><span class="s">决议公布 ' + esc(bjText(nx)) + " · " + esc(countdownText(nx)) + "</span></div>";
    }
    h += '<div class="fomc-sum-src muted small">来源：<a href="' + esc(CAL_URL) + '" target="_blank" rel="noopener noreferrer">美联储官网 FOMC 日程 ↗</a></div>';
    h += "</div>";
    return h;
  }

  function timelineHtml() {
    var years = ui.year === "all" ? data.years : [Number(ui.year)];
    var h = '<div class="fomc-tl-wrap"><div class="fomc-tl-head"><b>全年时间线</b><span class="muted small">点击节点定位到对应会议卡片</span>' +
      '<span class="fomc-legend"><i class="lg lg-hold"></i>维持 <i class="lg lg-hike"></i>加息 <i class="lg lg-cut"></i>降息 <i class="lg lg-up"></i>未召开</span></div>';
    years.forEach(function (y) {
      var ms = data.meetings.filter(function (m) { return m.year === y; });
      var heldN = ms.filter(isHeld).length;
      // [FIX-H8] 对 JSON 中的年份 y 与 m.action 枚举进行转义/白名单校验，防止未转义字段拼入 innerHTML
      h += '<div class="fomc-tl-year"><div class="fomc-tl-label">' + esc(y) + ' 年<span class="muted small">已召开 ' + heldN + " / " + ms.length + "</span></div>" +
        '<div class="fomc-tl" role="group" aria-label="' + esc(y) + ' 年 FOMC 会议时间线">';
      ms.forEach(function (m) {
        var held = isHeld(m);
        var act = actionKey(m);
        var cls = held ? "held act-" + act : "upcoming";
        var nx = data.nextMeetingId === m.id ? " is-next" : "";
        var mon = Number(m.decisionDate.slice(5, 7)) + "月";
        var sm = String(m.startDate || "").slice(5, 7), em = String(m.endDate || "").slice(5, 7);
        var sd = String(m.startDate || "").slice(8).replace(/^0/, ""), ed = String(m.endDate || "").slice(8).replace(/^0/, "");
        var days = (sm && em && sm !== em) ? (Number(sm) + "/" + sd + "–" + Number(em) + "/" + ed) : (sd + "–" + ed);
        h += '<button type="button" class="fomc-node ' + esc(cls) + nx + '" data-fomc-node="' + esc(m.id) + '" title="' + esc(m.usDateText + " · " + bjText(m)) + '">' +
          '<span class="nd-mon">' + mon + (m.sep ? '<i class="nd-sep" title="含经济预测摘要（点阵图）">◆</i>' : "") + "</span>" +
          '<span class="nd-dot"></span>' +
          '<span class="nd-days">' + esc(days) + "</span>" +
          '<span class="nd-badge">' + (held ? esc(actionLabel(m)) : "未召开") + "</span>" +
          (held ? '<span class="nd-range">' + esc(m.targetRange) + "</span>" : '<span class="nd-range">北京 ' + esc(m.beijing.beijingDate.slice(5).replace("-", "/")) + " " + esc(m.beijing.beijingTime) + "</span>") +
          "</button>";
      });
      h += "</div></div>";
    });
    h += '<div class="muted small fomc-tl-note">◆ 表示该次会议公布经济预测摘要（SEP，含点阵图）。日期为美国会议日期；决议通常于会议第二天美东 14:00 公布。</div></div>';
    return h;
  }

  function filterGroup(label, key, opts) {
    return '<div class="fomc-fgroup"><span class="fomc-flabel">' + esc(label) + '</span><div class="filters">' + opts.map(function (o) {
      return '<button type="button" data-fomc-filter="' + esc(key) + '" data-val="' + esc(o[0]) + '" aria-pressed="' + (ui[key] === o[0]) + '">' + esc(o[1]) + "</button>";
    }).join("") + "</div></div>";
  }
  function yearOptions() {
    var ys = (data && Array.isArray(data.years) && data.years.length) ? data.years.slice() : [];
    if (!ys.length && data && Array.isArray(data.meetings)) {
      data.meetings.forEach(function (m) { if (m && m.year && ys.indexOf(m.year) < 0) ys.push(m.year); });
      ys.sort();
    }
    if (!ys.length) ys = [2026, 2027];
    return [["all", "全部"]].concat(ys.map(function (y) { return [String(y), y + " 年"]; }));
  }
  function filtersHtml() {
    return '<div class="fomc-filters">' +
      filterGroup("年份", "year", yearOptions()) +
      filterGroup("状态", "status", [["all", "全部"], ["held", "已召开"], ["upcoming", "未召开"]]) +
      filterGroup("决议与类型", "kind", [["all", "全部"], ["cut", "降息"], ["hike", "加息"], ["hold", "维持利率"], ["sep", "含点阵图 (SEP)"]]) +
      "</div>";
  }

  function match(m) {
    if (ui.year !== "all" && String(m.year) !== ui.year) return false;
    if (ui.status === "held" && !isHeld(m)) return false;
    if (ui.status === "upcoming" && isHeld(m)) return false;
    if (ui.kind === "sep") return !!m.sep;
    if (ui.kind !== "all") return isHeld(m) && m.action === ui.kind;
    return true;
  }

  function cardHtml(m) {
    var nx = data.nextMeetingId === m.id ? '<span class="fomc-pill fomc-pill-next">下次会议</span>' : "";
    var sep = m.sep ? '<span class="fomc-pill fomc-pill-sep">含点阵图</span>' : "";
    var dates = '<div class="fomc-dates"><div class="fomc-us">' + esc(m.usDateText) + '</div><div class="fomc-bj">决议公布：' + esc(bjText(m)) + "</div></div>";
    if (isHeld(m)) {
      var act = actionKey(m);
      return '<button type="button" class="fomc-card held act-' + act + '" data-fomc-card="' + esc(m.id) + '" id="fomc-card-' + esc(m.id) + '">' +
        '<div class="fomc-top"><span class="fomc-badge fomc-b-held">已召开</span><span class="fomc-badge fomc-b-' + act + '">' + esc(actionLabel(m)) + "</span>" +
        '<span class="fomc-range">' + esc(m.targetRange) + "</span>" + sep + "</div>" + dates +
        '<div class="fomc-core">' + esc(m.summaryZh || "") + "</div>" +
        '<div class="fomc-bottom"><span class="muted small">投票 ' + esc(voteText(m)) + '</span><span class="fomc-more">查看详情 →</span></div></button>';
    }
    return '<button type="button" class="fomc-card upcoming" data-fomc-card="' + esc(m.id) + '" id="fomc-card-' + esc(m.id) + '">' +
      '<div class="fomc-top"><span class="fomc-badge fomc-b-upcoming">未召开</span>' + sep + nx +
      '<span class="fomc-count">' + esc(countdownText(m)) + "</span></div>" + dates +
      '<div class="fomc-pending">' + (isPending(m) ? "会议已结束，官方声明待发布" : "暂时未开启会议") + "</div></button>";
  }

  function groups() {
    var list = data.meetings.filter(match);
    return {
      all: list,
      held: list.filter(isHeld),
      upcoming: list.filter(function (m) { return !isHeld(m); })
    };
  }
  function collapseToolbarHtml(g) {
    var h = '<div class="cpi-collapse-bar" role="group" aria-label="折叠或展开 FOMC 卡片">';
    [["held", "已召开", g.held.length], ["upcoming", "未召开", g.upcoming.length]].forEach(function (x) {
      if (!x[2]) return;
      var c = collapsed[x[0]];
      h += '<button type="button" class="cpi-collapse-btn' + (c ? " is-collapsed" : "") + '" data-fomc-collapse="' + x[0] + '" aria-expanded="' + (!c) + '">' +
        '<span class="cpi-collapse-ico" aria-hidden="true">' + (c ? "▸" : "▾") + "</span>" +
        (c ? "一键展开" : "一键折叠") + x[1] + " (" + x[2] + ")</button>";
    });
    return h + "</div>";
  }
  function sectionHtml(key, title, items) {
    if (!items.length) return "";
    var c = collapsed[key];
    var h = '<section class="cpi-sec' + (c ? " is-collapsed" : "") + '" data-fomc-sec="' + key + '">' +
      '<button type="button" class="cpi-sec-head" data-fomc-collapse="' + key + '" aria-expanded="' + (!c) + '">' +
      '<span class="cpi-collapse-ico" aria-hidden="true">' + (c ? "▸" : "▾") + "</span>" +
      "<b>" + title + "（" + items.length + " 次）</b>" +
      '<span class="cpi-sec-act muted small">' + (c ? "展开" : "折叠") + "</span></button>";
    if (c) {
      h += '<button type="button" class="cpi-sec-folded" data-fomc-collapse="' + key + '">' + (key === "held" ? "已折叠 " + items.length + " 次已召开会议 · 点击展开" : "已折叠 " + items.length + " 次未召开会议 · 点击展开") + "</button>";
    } else {
      h += '<div class="fomc-grid">' + items.map(cardHtml).join("") + "</div>";
    }
    return h + "</section>";
  }
  function cardsHtml() {
    var g = groups();
    var h = collapseToolbarHtml(g) + '<div class="fomc-count-line muted small">共 ' + g.all.length + " 次会议</div>";
    if (!g.all.length) return h + '<p class="muted">当前筛选条件下没有会议，可切换其他筛选。</p>';
    return h + sectionHtml("held", "已召开会议", g.held) + sectionHtml("upcoming", "未召开会议", g.upcoming);
  }
  function toggleCollapse(key, force) {
    if (key !== "held" && key !== "upcoming") return;
    collapsed[key] = typeof force === "boolean" ? force : !collapsed[key];
    saveCollapse();
    document.querySelectorAll("[data-fomc]").forEach(function (box) { repaintCards(box); });
  }

  function fmtBjTime(iso) {
    if (!iso) return "";
    if (SD.fmtBjTime) {
      var s = SD.fmtBjTime(iso);
      return /^\d{4}-\d{2}-\d{2}\s/.test(s) ? s + " UTC+8" : s;
    }
    return String(iso);
  }
  function chartHtml() {
    var MC = window.StockMacroCharts;
    return MC && typeof MC.renderFomcChartCard === "function" ? '<div class="mch-slot">' + MC.renderFomcChartCard(data.meetings) + "</div>" : "";
  }
  function paint(box) {
    var staleHtml = data.stale ? '<div class="stale-banner">数据截至 ' + esc(data.dataAsOf || (data.updatedAt || "").slice(0, 10) || "—") + '，本次自动更新失败，当前展示为历史缓存' + (data.lastError ? "（" + esc(data.lastError) + "）" : "") + "。</div>" : "";
    box.innerHTML = staleHtml + summaryHtml() + chartHtml() + timelineHtml() + filtersHtml() + '<div class="fomc-cards">' + cardsHtml() + "</div>" +
      '<p class="note fomc-foot">数据来源：<a href="' + esc(safeUrl(data.sourceUrl || "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm")) + '" target="_blank" rel="noopener noreferrer">美联储官网 federalreserve.gov ↗</a>（FOMC 官方日程与声明）；2026 年中文要点为人工翻译自美联储官方声明，未来新增会议自动生成摘要并明确标注；英文原件在详情中完整留存。' + (data.updatedAt ? "同步于 " + esc(fmtBjTime(data.updatedAt)) + "。" : "") + "</p>";
  }
  function repaintCards(box) {
    var c = box.querySelector(".fomc-cards");
    if (c) c.innerHTML = cardsHtml();
    box.querySelectorAll("[data-fomc-filter]").forEach(function (b) {
      b.setAttribute("aria-pressed", String(ui[b.getAttribute("data-fomc-filter")] === b.getAttribute("data-val")));
    });
  }

  // ------------------------------------------------------------ modal
  function ensureModal() {
    if (modal) return modal;
    modal = document.createElement("div");
    modal.className = "earn-modal fomc-modal";
    modal.hidden = true;
    modal.innerHTML = '<div class="em-backdrop" data-fomc-close></div>' +
      '<div class="em-dialog" role="dialog" aria-modal="true" aria-labelledby="fomc-modal-title">' +
      '<div class="em-head"><div class="em-titles"><div class="em-company" id="fomc-modal-title"></div><div class="em-sub" id="fomc-modal-sub"></div></div>' +
      '<button type="button" class="em-close" data-fomc-close aria-label="关闭">×</button></div>' +
      '<div class="em-tabs" role="tablist" id="fomc-modal-tabs"></div>' +
      '<div class="em-body" id="fomc-modal-body"></div></div>';
    document.body.appendChild(modal);
    return modal;
  }
  function linkBtn(label, url, primary) {
    if (!url) return "";
    return '<a class="btn' + (primary ? " em-btn-primary" : "") + '" href="' + esc(safeUrl(url)) + '" target="_blank" rel="noopener noreferrer">' + esc(label) + " ↗</a>";
  }
  function heldZh(m) {
    var h = '<div class="fomc-decision"><div class="fomc-top"><span class="fomc-badge fomc-b-held">已召开</span><span class="fomc-badge fomc-b-' + actionKey(m) + '">' + esc(actionLabel(m)) + "</span>" +
      (m.sep ? '<span class="fomc-pill fomc-pill-sep">含点阵图 (SEP)</span>' : "") + "</div>" +
      '<div class="fomc-dec-grid">' +
      '<div><span class="k">联邦基金利率目标区间</span><b>' + esc(m.targetRange) + "</b></div>" +
      '<div><span class="k">利率变动</span><b>' + (m.changeBp ? (m.changeBp > 0 ? "+" : "−") + Math.abs(m.changeBp) + " bp" : "0 bp（维持）") + "</b></div>" +
      '<div><span class="k">投票结果（赞成–反对）</span><b>' + esc(voteText(m)) + "</b></div>" +
      '<div><span class="k">决议公布时间</span><b>' + esc(bjText(m)) + "</b></div>" +
      "</div>" +
      '<div class="em-summary">' + esc(m.summaryZh || "") + "</div></div>";
    if (m.stale) h = '<div class="stale-banner">本次官方声明抓取失败，当前展示为历史缓存' + (m.lastError ? "（" + esc(m.lastError) + "）" : "") + "。</div>" + h;
    h += '<section class="em-sec"><h4>' + (m.zhAuto ? '自动提取摘要（未人工校对）' : '中文核心要点（人工翻译自美联储官方声明）') + '</h4><dl class="fomc-takeaways">' +
      (m.takeawaysZh || []).map(function (t) { return "<dt>" + esc(t.topic) + "</dt><dd" + (/英文/.test(t.topic) ? ' lang="en"' : "") + ">" + esc(t.text) + "</dd>"; }).join("") + "</dl></section>";
    if (m.minutesReleased) h += '<p class="muted small">会议纪要（Minutes）发布日期：' + esc(m.minutesReleased) + "</p>";
    h += '<div class="em-actions">' + linkBtn("官方声明 Statement", m.statementUrl, true) + linkBtn("新闻发布会", m.pressConferenceUrl) +
      linkBtn("经济预测摘要 SEP", m.sepUrl) + linkBtn("会议纪要 Minutes", m.minutesUrl) + linkBtn("政策实施说明", m.implementationNoteUrl) + "</div>";
    return h;
  }
  function englishText(m) { return (m.statementEn || []).join("\n\n"); }
  function heldEn(m) {
    var h = '<div class="em-en-title" lang="en">Federal Reserve issues FOMC statement — ' + esc(m.decisionDate) + "</div>";
    if (m.releaseTimeEt) h += '<p class="muted small" lang="en">For release at ' + esc(m.releaseTimeEt) + "</p>";
    h += '<div class="fomc-en" lang="en">' + (m.statementEn || []).map(function (p) { return "<p>" + esc(p) + "</p>"; }).join("") + "</div>";
    h += '<div class="table-wrap"><table class="em-table em-meta"><tbody>' +
      '<tr><td>官方声明</td><td class="em-url" lang="en">' + esc(m.statementUrl || "—") + "</td></tr>" +
      (m.minutesUrl ? '<tr><td>会议纪要</td><td class="em-url" lang="en">' + esc(m.minutesUrl) + "</td></tr>" : "") +
      "</tbody></table></div>";
    h += '<div class="em-actions">' + linkBtn("打开官方英文声明", m.statementUrl, true) + linkBtn("新闻发布会", m.pressConferenceUrl) +
      linkBtn("经济预测摘要 SEP", m.sepUrl) + linkBtn("会议纪要 Minutes", m.minutesUrl) +
      '<button type="button" class="btn" data-fomc-copy>复制英文原文</button>' +
      (m.statementUrl ? '<a class="btn" href="' + esc(translateUrl(m.statementUrl)) + '" target="_blank" rel="noopener noreferrer">网页全文中译 ↗</a>' : "") +
      '<span class="em-copy-status muted small" aria-live="polite"></span></div>';
    return h;
  }
  function upcomingHtml(m) {
    var d = daysUntil(m);
    return '<div class="fomc-decision"><div class="fomc-top"><span class="fomc-badge fomc-b-upcoming">未召开</span>' +
      (m.sep ? '<span class="fomc-pill fomc-pill-sep">含点阵图 (SEP)</span>' : "") + '<span class="fomc-count">' + esc(countdownText(m)) + "</span></div>" +
      '<div class="fomc-dec-grid">' +
      '<div><span class="k">美国会议日期</span><b>' + esc(m.usDateText) + "</b></div>" +
      '<div><span class="k">决议公布时间</span><b>' + esc(bjText(m)) + "</b></div>" +
      '<div><span class="k">美东公布时间</span><b>' + esc(m.decisionDate) + " 14:00 " + esc(m.beijing.usTimeZone || "") + "</b></div>" +
      '<div><span class="k">倒计时</span><b>' + esc(isPending(m) ? "声明待发布" : !isFinite(d) ? "待定" : d <= 0 ? "今天" : d + " 天") + "</b></div>" +
      "</div>" +
      '<div class="fomc-pending fomc-pending-lg">' + (isPending(m) ? "会议已结束，官方声明待发布" : "暂时未开启会议") + "</div></div>" +
      '<div class="em-actions">' + linkBtn("美联储官网 FOMC 日程", CAL_URL, true) + "</div>";
  }
  function renderModal() {
    if (!modalState) return;
    var m = byId(modalState.id);
    if (!m) return;
    modal.querySelector("#fomc-modal-title").textContent = "FOMC 会议 · " + m.usDateText;
    modal.querySelector("#fomc-modal-sub").textContent = "决议公布：" + bjText(m) + (isHeld(m) ? " · " + actionLabel(m) + " · 目标区间 " + m.targetRange : " · 未召开");
    var tabs = modal.querySelector("#fomc-modal-tabs");
    var body = modal.querySelector("#fomc-modal-body");
    if (isHeld(m)) {
      tabs.hidden = false;
      var tabList = [["zh", "中文核心要点"]];
      if (window.StockMacroCharts && typeof window.StockMacroCharts.renderFomcDiffTab === "function") {
        tabList.push(["diff", "声明措辞对比 (Diff)"]);
      }
      tabList.push(["en", "英文原件留存"]);
      tabs.innerHTML = tabList.map(function (t) {
        return '<button type="button" role="tab" data-fomc-tab="' + t[0] + '" aria-selected="' + (modalState.tab === t[0]) + '">' + t[1] + "</button>";
      }).join("");
      if (modalState.tab === "en") body.innerHTML = heldEn(m);
      else if (modalState.tab === "diff" && window.StockMacroCharts && typeof window.StockMacroCharts.renderFomcDiffTab === "function") {
        body.innerHTML = window.StockMacroCharts.renderFomcDiffTab(m, data ? data.meetings : [], {
          baseId: modalState.diffBaseId || "",
          onlyChanged: !!modalState.diffOnlyChanged
        });
      } else {
        body.innerHTML = heldZh(m);
      }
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
    modalState = { id: id, tab: tab || "zh", diffBaseId: "", diffOnlyChanged: false };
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
    var card = document.getElementById("fomc-card-" + id);
    if (!card) return false;
    card.scrollIntoView({ behavior: "smooth", block: "center" });
    card.classList.remove("fomc-flash");
    void card.offsetWidth;
    card.classList.add("fomc-flash");
    setTimeout(function () { card.classList.remove("fomc-flash"); }, 1800);
    return true;
  }

  document.addEventListener("change", function (e) {
    var sel = e.target && e.target.closest ? e.target.closest("[data-fomc-diff-base]") : null;
    if (!sel || !modalState) return;
    modalState.diffBaseId = sel.value || "";
    renderModal();
  });

  document.addEventListener("click", function (e) {
    var t = e.target.closest && e.target.closest("[data-fomc-filter],[data-fomc-card],[data-fomc-node],[data-fomc-close],[data-fomc-tab],[data-fomc-copy],[data-fomc-collapse],[data-fomc-diff-filter],[data-fomc-diff-copy]");
    if (!t) return;
    if (t.hasAttribute("data-fomc-close")) { closeModal(); return; }
    if (t.hasAttribute("data-fomc-tab")) { if (modalState) { modalState.tab = t.getAttribute("data-fomc-tab"); renderModal(); } return; }
    if (t.hasAttribute("data-fomc-diff-filter")) {
      if (modalState) {
        modalState.diffOnlyChanged = t.getAttribute("data-fomc-diff-filter") === "changed";
        renderModal();
      }
      return;
    }
    if (t.hasAttribute("data-fomc-diff-copy")) {
      if (modalState && window.StockMacroCharts && typeof window.StockMacroCharts.getFomcDiffPlainText === "function") {
        var dm = byId(modalState.id);
        if (dm) {
          var txt = window.StockMacroCharts.getFomcDiffPlainText(dm, data ? data.meetings : [], modalState.diffBaseId || "");
          if (txt) copyText(txt, modal.querySelector(".em-copy-status"));
        }
      }
      return;
    }
    if (t.hasAttribute("data-fomc-copy")) { if (modalState) { var mm = byId(modalState.id); if (mm) copyText(englishText(mm), modal.querySelector(".em-copy-status")); } return; }
    if (t.hasAttribute("data-fomc-collapse")) { toggleCollapse(t.getAttribute("data-fomc-collapse")); return; }
    if (t.hasAttribute("data-fomc-filter")) {
      ui[t.getAttribute("data-fomc-filter")] = t.getAttribute("data-val");
      var box = t.closest("[data-fomc]");
      if (!box) return;
      if (t.getAttribute("data-fomc-filter") === "year") paint(box);
      else repaintCards(box);
      return;
    }
    var id = t.getAttribute("data-fomc-card") || t.getAttribute("data-fomc-node");
    var m = byId(id);
    if (!m) return;
    if (t.hasAttribute("data-fomc-node")) {
      var host = t.closest("[data-fomc]");
      if (!match(m) && host) { // 节点被筛选隐藏时，放宽筛选使其可见
        if (ui.year !== "all" && String(m.year) !== ui.year) ui.year = "all";
        ui.status = "all"; ui.kind = "all";
        paint(host);
      }
      var grp = isHeld(m) ? "held" : "upcoming";
      if (collapsed[grp]) {
        collapsed[grp] = false;
        saveCollapse();
        document.querySelectorAll("[data-fomc]").forEach(function (box) { repaintCards(box); });
      }
      highlight(id);
      document.querySelectorAll(".fomc-node.is-active[data-fomc-node]").forEach(function (n) { n.classList.remove("is-active"); });
      var allNodes = (host || document).querySelectorAll("[data-fomc-node]");
      for (var ni = 0; ni < allNodes.length; ni++) {
        if (allNodes[ni].getAttribute("data-fomc-node") === String(id)) { allNodes[ni].classList.add("is-active"); break; }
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
    if (m === "fomc") return moduleHtml();
    return prevModule ? prevModule(m, s) : "";
  };
  var prevAfter = H.afterRender;
  H.afterRender = function (s, info) {
    if (prevAfter) prevAfter(s, info);
    var boxes = document.querySelectorAll("[data-fomc]");
    if (!boxes.length) return;
    load().then(function () {
      for (var i = 0; i < boxes.length; i++) if (boxes[i].isConnected) paint(boxes[i]);
    }, function (err) {
      for (var i = 0; i < boxes.length; i++) if (boxes[i].isConnected) boxes[i].innerHTML = '<div class="search-note">无法加载 data/fomc.json（' + esc(err.message) + '）。可直接查看 <a href="' + esc(CAL_URL) + '" target="_blank" rel="noopener noreferrer">美联储官网 FOMC 日程 ↗</a>。</div>';
    });
  };

  window.StockFomc = { reload: function () { data = null; loading = null; return load(true); }, open: openModal, close: closeModal, ui: ui, getData: function () { return data; } };
})();
