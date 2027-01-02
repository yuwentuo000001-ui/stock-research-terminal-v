/* 美国非农数据（NFP）模块：全年时间线 + 多维筛选 + 发布卡片 + 详情弹窗。
   版式与交互与「美联储 FOMC 会议」模块一致。
   数据：data/nfp.json（由 scripts/update_nfp.py 从 bls.gov 官方发布日程、存档新闻稿与 BLS 公共数据 API 生成）。 */
(function () {
  "use strict";
  var SD = window.StockDash;
  if (!SD) return;
  var H = window.StockDashHooks = window.StockDashHooks || {};
  var SCHED_URL = "https://www.bls.gov/schedule/news_release/empsit.htm";
  var ARCH_URL = "https://www.bls.gov/bls/news-release/empsit.htm";

  var data = null, loading = null, reqSeq = 0;
  var ui = { year: "all", status: "all", kind: "all" };
  var modal = null, modalState = null, lastFocus = null;
  var LS_COLLAPSE = "stockDashboardNfpCollapse";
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
  function isNum(v) { return typeof v === "number" && isFinite(v); }

  function load(force) {
    if (data && !force) return Promise.resolve(data);
    if (!loading || force) {
      var mySeq = ++reqSeq;
      var req = SD.fetchJson ? SD.fetchJson("data/nfp.json", { force: !!force }) : fetch("data/nfp.json", { cache: force ? "reload" : "no-cache" }).then(function (r) {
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
  // 已过公布时间但官方数据尚未入库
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
  function fmtK(k) { if (!isNum(k)) return "—"; var r = Math.round(k * 10) / 10; return sign(r) + (Math.abs(r) % 1 ? Math.abs(r).toFixed(1) : String(Math.abs(r))) + "K"; }
  function fmtWan(k) { if (!isNum(k)) return "—"; return sign(k) + (Math.abs(k) / 10).toFixed(1) + " 万"; }
  function changeText(m) { return fmtWan(m.payrollChangeK) + "（" + fmtK(m.payrollChangeK) + "）"; }
  function pct(v) { return !isNum(v) ? "—" : v.toFixed(1) + "%"; }
  function signedPct(v) { return !isNum(v) ? "—" : sign(v) + Math.abs(v).toFixed(1) + "%"; }
  function momText(m) {
    if (m.aheMomLittleChanged) return "基本持平";
    return signedPct(m.aheMomPct);
  }
  function strengthLabel(s) { return s === "strong" ? "强劲" : s === "moderate" ? "温和" : s === "weak" ? "偏弱" : ""; }
  // [FIX-H8] 对 JSON 中的 m.strength 做白名单校验，避免任意字符串拼入 HTML class 属性
  function strengthOf(m) {
    if (m.strength === "strong" || m.strength === "moderate" || m.strength === "weak") return m.strength;
    var k = m.payrollChangeK;
    if (!isNum(k)) return "";
    return k >= 150 ? "strong" : k >= 50 ? "moderate" : "weak";
  }

  // ------------------------------------------------------------ module html
  function moduleHtml() {
    return '<div class="fomc nfp" data-nfp><p class="muted small" style="margin:0">正在加载美国非农数据…</p></div>';
  }

  function summaryHtml() {
    var nx = data.nextReleaseId ? byId(data.nextReleaseId) : null;
    var last = data.latestReleasedId ? byId(data.latestReleasedId) : null;
    var h = '<div class="fomc-summary">';
    if (last) {
      h += '<div class="fomc-sum-item"><span class="k">最新非农新增（' + esc(last.refLabel) + '非农）</span><span class="v nfp-v-' + esc(strengthOf(last)) + '">' + esc(fmtWan(last.payrollChangeK)) + '（' + esc(fmtK(last.payrollChangeK)) + '）</span>' +
        '<span class="s">' + esc(last.usDateText) + "公布 · 首次公布值" +
        (isNum(last.payrollChangeRevisedK) && isNum(last.payrollChangeK) && Math.abs(last.payrollChangeRevisedK - last.payrollChangeK) >= 0.5 ? " · 修正后 " + esc(fmtK(last.payrollChangeRevisedK)) : "") + "</span></div>";
      h += '<div class="fomc-sum-item"><span class="k">失业率</span><span class="v">' + esc(pct(last.unemploymentRate)) + "</span>" +
        '<span class="s">平均时薪 ' + (isNum(last.aheLevel) ? "$" + last.aheLevel.toFixed(2) : "—") + " · 同比 " + esc(signedPct(last.aheYoyPct)) + "</span></div>";
    }
    if (nx) {
      h += '<div class="fomc-sum-item"><span class="k">下次公布（' + esc(nx.refLabel) + '非农）</span><span class="v">' + esc(bjText(nx)) + '</span><span class="s">' + esc(usText(nx)) + " · " + esc(countdownText(nx)) + "</span></div>";
    }
    h += '<div class="fomc-sum-src muted small">来源：<a href="' + esc(SCHED_URL) + '" target="_blank" rel="noopener noreferrer">BLS 官方发布日程 ↗</a> · <a href="' + esc(ARCH_URL) + '" target="_blank" rel="noopener noreferrer">BLS 就业报告存档 ↗</a></div>';
    h += "</div>";
    return h;
  }

  function timelineHtml() {
    var years = ui.year === "all" ? data.years : [Number(ui.year)];
    var h = '<div class="fomc-tl-wrap"><div class="fomc-tl-head"><b>全年时间线</b><span class="muted small">点击节点定位到对应非农卡片</span>' +
      '<span class="fomc-legend"><i class="lg nfp-lg-strong"></i>强劲 <i class="lg nfp-lg-moderate"></i>温和 <i class="lg nfp-lg-weak"></i>偏弱 <i class="lg lg-up"></i>未公布</span></div>';
    years.forEach(function (y) {
      var ms = data.releases.filter(function (m) { return m.year === y; });
      var relN = ms.filter(isReleased).length;
      h += '<div class="fomc-tl-year"><div class="fomc-tl-label">' + esc(y) + ' 年<span class="muted small">已公布 ' + relN + " / " + ms.length + "</span></div>" +
        '<div class="fomc-tl" role="group" aria-label="' + esc(y) + ' 年非农时间线">';
      ms.forEach(function (m) {
        var rel = isReleased(m);
        var cls = rel ? "held nfp-st-" + strengthOf(m) : "upcoming";
        var nx = data.nextReleaseId === m.id ? " is-next" : "";
        var mon = Number(m.releaseDate.slice(5, 7)) + "月";
        h += '<button type="button" class="fomc-node ' + esc(cls) + nx + '" data-nfp-node="' + esc(m.id) + '" title="' + esc(m.title + " · " + usText(m) + " · " + bjText(m)) + '">' +
          '<span class="nd-mon">' + mon + "</span>" +
          '<span class="nd-dot"></span>' +
          '<span class="nd-days">' + esc(m.releaseDate.slice(5).replace("-", "/")) + "</span>" +
          '<span class="nd-badge">' + (rel ? esc(fmtK(m.payrollChangeK)) : "未公布") + "</span>" +
          '<span class="nd-range"><span class="nd-rl">' + esc(m.refMonth) + '月数据</span><span class="nd-rl">' + (rel ? "失业率 " + esc(pct(m.unemploymentRate)) : "北京 " + esc(m.beijing.beijingDate.slice(5).replace("-", "/")) + " " + esc(m.beijing.beijingTime)) + "</span></span>" +
          "</button>";
      });
      h += "</div></div>";
    });
    h += '<div class="muted small fomc-tl-note">按公布年份归类：节点上方为公布月份，日期为美国公布日期（美东 08:30）；节点下方标注数据所属月份。非农新增为当期新闻稿首次公布值。强劲 ≥15 万、温和 5–15 万、偏弱 &lt;5 万（含减少）。</div></div>';
    return h;
  }

  function filterGroup(label, key, opts) {
    return '<div class="fomc-fgroup"><span class="fomc-flabel">' + esc(label) + '</span><div class="filters">' + opts.map(function (o) {
      return '<button type="button" data-nfp-filter="' + esc(key) + '" data-val="' + esc(o[0]) + '" aria-pressed="' + (ui[key] === o[0]) + '">' + esc(o[1]) + "</button>";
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
      filterGroup("就业表现", "kind", [["all", "全部"], ["strong", "强劲 (≥15万)"], ["moderate", "温和 (5–15万)"], ["weak", "偏弱 (<5万)"]]) +
      "</div>";
  }

  function match(m) {
    if (ui.year !== "all" && String(m.year) !== ui.year) return false;
    if (ui.status === "released" && !isReleased(m)) return false;
    if (ui.status === "upcoming" && isReleased(m)) return false;
    if (ui.kind !== "all") return isReleased(m) && strengthOf(m) === ui.kind;
    return true;
  }

  function revPairPct(initVal, revVal, signed) {
    var f = signed ? signedPct : pct;
    if (!isNum(initVal)) return "—";
    if (isNum(revVal) && Math.abs(revVal - initVal) >= 0.05) {
      return "初值 " + f(initVal) + " · BLS 最新修正 " + f(revVal);
    }
    return f(initVal);
  }
  function revPairUsd(initVal, revVal) {
    if (!isNum(initVal)) return "—";
    if (isNum(revVal) && Math.abs(revVal - initVal) >= 0.005) {
      return "初值 $" + initVal.toFixed(2) + " · BLS 最新修正 $" + revVal.toFixed(2);
    }
    return "$" + initVal.toFixed(2);
  }
  function revSub(initVal, revVal, tol, fmtFn) {
    if (!isNum(initVal) || !isNum(revVal)) return "";
    if (Math.abs(revVal - initVal) < tol) return "";
    return '<em class="rev-sub">修正 ' + esc(fmtFn(revVal)) + "</em>";
  }
  function metricsHtml(m) {
    var al = m.apiLatest || {};
    return '<div class="nfp-metrics">' +
      '<span><i>新增非农</i><b>' + esc(fmtK(m.payrollChangeK)) + revSub(m.payrollChangeK, m.payrollChangeRevisedK, 0.5, fmtK) + "</b></span>" +
      '<span><i>失业率</i><b>' + esc(pct(m.unemploymentRate)) + revSub(m.unemploymentRate, al.unemploymentRate, 0.05, pct) + "</b></span>" +
      '<span><i>时薪环比</i><b>' + esc(momText(m)) + revSub(m.aheMomPct, al.aheMomPct, 0.05, signedPct) + "</b></span>" +
      '<span><i>时薪同比</i><b>' + esc(signedPct(m.aheYoyPct)) + revSub(m.aheYoyPct, al.aheYoyPct, 0.05, signedPct) + "</b></span>" +
      "</div>";
  }

  function cardHtml(m) {
    var nx = data.nextReleaseId === m.id ? '<span class="fomc-pill fomc-pill-next">下次公布</span>' : "";
    var dates = '<div class="fomc-dates"><div class="fomc-us">' + esc(m.title) + '</div><div class="fomc-bj">公布：' + esc(usText(m)) + " · " + esc(bjText(m)) + "</div></div>";
    if (isReleased(m)) {
      var st = strengthOf(m);
      return '<button type="button" class="fomc-card held nfp-card nfp-st-' + esc(st) + '" data-nfp-card="' + esc(m.id) + '" id="nfp-card-' + esc(m.id) + '">' +
        '<div class="fomc-top"><span class="fomc-badge fomc-b-held">已公布</span><span class="fomc-badge nfp-b-' + esc(st) + '">' + esc(changeText(m)) + "</span>" +
        '<span class="fomc-pill nfp-pill-ur">失业率 ' + esc(pct(m.unemploymentRate)) + "</span></div>" + dates +
        metricsHtml(m) +
        '<div class="fomc-core">' + esc(m.summaryZh || "") + "</div>" +
        '<div class="fomc-bottom"><span class="muted small">就业表现：' + esc(strengthLabel(st)) + '</span><span class="fomc-more">查看详情 →</span></div></button>';
    }
    return '<button type="button" class="fomc-card upcoming nfp-card" data-nfp-card="' + esc(m.id) + '" id="nfp-card-' + esc(m.id) + '">' +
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
    var h = '<div class="cpi-collapse-bar" role="group" aria-label="折叠或展开 非农卡片">';
    [["held", "已公布", g.held.length], ["upcoming", "未公布", g.upcoming.length]].forEach(function (x) {
      if (!x[2]) return;
      var c = collapsed[x[0]];
      h += '<button type="button" class="cpi-collapse-btn' + (c ? " is-collapsed" : "") + '" data-nfp-collapse="' + x[0] + '" aria-expanded="' + (!c) + '">' +
        '<span class="cpi-collapse-ico" aria-hidden="true">' + (c ? "▸" : "▾") + "</span>" +
        (c ? "一键展开" : "一键折叠") + x[1] + " (" + x[2] + ")</button>";
    });
    return h + "</div>";
  }
  function sectionHtml(key, title, items) {
    if (!items.length) return "";
    var c = collapsed[key];
    var h = '<section class="cpi-sec' + (c ? " is-collapsed" : "") + '" data-nfp-sec="' + key + '">' +
      '<button type="button" class="cpi-sec-head" data-nfp-collapse="' + key + '" aria-expanded="' + (!c) + '">' +
      '<span class="cpi-collapse-ico" aria-hidden="true">' + (c ? "▸" : "▾") + "</span>" +
      "<b>" + title + "（" + items.length + " 期）</b>" +
      '<span class="cpi-sec-act muted small">' + (c ? "展开" : "折叠") + "</span></button>";
    if (c) {
      h += '<button type="button" class="cpi-sec-folded" data-nfp-collapse="' + key + '">' + (key === "held" ? "已折叠 " + items.length + " 期已公布数据 · 点击展开" : "已折叠 " + items.length + " 期未公布数据 · 点击展开") + "</button>";
    } else {
      h += '<div class="fomc-grid">' + items.map(cardHtml).join("") + "</div>";
    }
    return h + "</section>";
  }
  function cardsHtml() {
    var g = groups();
    var h = collapseToolbarHtml(g) + '<div class="fomc-count-line muted small">共 ' + g.all.length + " 期非农报告</div>";
    if (!g.all.length) return h + '<p class="muted">当前筛选条件下没有非农报告，可切换其他筛选。</p>';
    return h + sectionHtml("held", "已公布数据", g.held) + sectionHtml("upcoming", "未公布数据", g.upcoming);
  }
  function toggleCollapse(key, force) {
    if (key !== "held" && key !== "upcoming") return;
    collapsed[key] = typeof force === "boolean" ? force : !collapsed[key];
    saveCollapse();
    document.querySelectorAll("[data-nfp]").forEach(function (box) { repaintCards(box); });
  }

  function fmtBjTime(iso) {
    if (!iso) return "";
    if (SD.fmtBjTime) {
      var s = SD.fmtBjTime(iso);
      return /^\d{4}-\d{2}-\d{2}\s/.test(s) ? s + " UTC+8" : s;
    }
    return String(iso);
  }
  var chartMode = "initial";
  function chartHtml() {
    var MC = window.StockMacroCharts;
    return MC && typeof MC.renderNfpChartCard === "function" ? '<div class="mch-slot">' + MC.renderNfpChartCard(data.releases, chartMode) + "</div>" : "";
  }
  function paint(box) {
    var staleHtml = data.stale ? '<div class="stale-banner">数据截至 ' + esc(data.dataAsOf || (data.updatedAt || "").slice(0, 10) || "—") + '，本次自动更新失败，当前展示为历史缓存' + (data.lastError ? "（" + esc(data.lastError) + "）" : "") + "。</div>" : "";
    var iaNote = "";
    if (data.usedInternetArchive) {
      iaNote = '<div class="ia-disclosure">来源通道说明：因 bls.gov 网页端对自动抓取返回 403，本模块的新闻稿正文与官方发布日程通过 <b>Internet Archive 保存的 BLS 官方页面快照</b>解析' +
        (data.scheduleArchiveUrl ? '（<a href="' + esc(safeUrl(data.scheduleArchiveUrl)) + '" target="_blank" rel="noopener noreferrer">Internet Archive 日程快照 ↗</a>）' : "") +
        '；“BLS 最新修正”数值直连 <a href="' + esc(safeUrl(data.apiUrl || "https://api.bls.gov/publicAPI/v1/timeseries/data/")) + '" target="_blank" rel="noopener noreferrer">BLS 官方公共数据 API ↗</a> 获取。</div>';
    }
    box.innerHTML = staleHtml + summaryHtml() + chartHtml() + timelineHtml() + filtersHtml() + '<div class="fomc-cards nfp-cards">' + cardsHtml() + "</div>" + iaNote +
      '<p class="note fomc-foot">数据来源：<a href="' + esc(safeUrl(SCHED_URL)) + '" target="_blank" rel="noopener noreferrer">美国劳工统计局（BLS）官方发布日程 ↗</a> · <a href="' + esc(safeUrl(ARCH_URL)) + '" target="_blank" rel="noopener noreferrer">Employment Situation 新闻稿存档 ↗</a> · BLS Public Data API（修订值）。' + (data.updatedAt ? "同步于 " + esc(fmtBjTime(data.updatedAt)) + "。" : "") + "</p>";
  }
  function repaintCards(box) {
    var c = box.querySelector(".nfp-cards");
    if (c) c.innerHTML = cardsHtml();
    box.querySelectorAll("[data-nfp-filter]").forEach(function (b) {
      b.setAttribute("aria-pressed", String(ui[b.getAttribute("data-nfp-filter")] === b.getAttribute("data-val")));
    });
  }

  // ------------------------------------------------------------ modal
  function ensureModal() {
    if (modal) return modal;
    modal = document.createElement("div");
    modal.className = "earn-modal fomc-modal nfp-modal";
    modal.hidden = true;
    modal.innerHTML = '<div class="em-backdrop" data-nfp-close></div>' +
      '<div class="em-dialog" role="dialog" aria-modal="true" aria-labelledby="nfp-modal-title">' +
      '<div class="em-head"><div class="em-titles"><div class="em-company" id="nfp-modal-title"></div><div class="em-sub" id="nfp-modal-sub"></div></div>' +
      '<button type="button" class="em-close" data-nfp-close aria-label="关闭">×</button></div>' +
      '<div class="em-tabs" role="tablist" id="nfp-modal-tabs"></div>' +
      '<div class="em-body" id="nfp-modal-body"></div></div>';
    document.body.appendChild(modal);
    return modal;
  }
  function linkBtn(label, url, primary) {
    if (!url) return "";
    return '<a class="btn' + (primary ? " em-btn-primary" : "") + '" href="' + esc(safeUrl(url)) + '" target="_blank" rel="noopener noreferrer">' + esc(label) + " ↗</a>";
  }
  function revisedDiffers(m) {
    return m.payrollChangeRevisedK !== null && m.payrollChangeRevisedK !== undefined && Math.abs(m.payrollChangeRevisedK - m.payrollChangeK) >= 0.5;
  }
  function releasedZh(m) {
    var st = strengthOf(m);
    var al = m.apiLatest || {};
    var h = (m.stale ? '<div class="stale-banner">本次 BLS 新闻稿抓取失败，当前展示为历史缓存' + (m.lastError ? "（" + esc(m.lastError) + "）" : "") + "。</div>" : "") +
      '<div class="fomc-decision"><div class="fomc-top"><span class="fomc-badge fomc-b-held">已公布</span><span class="fomc-badge nfp-b-' + esc(st) + '">' + esc(changeText(m)) + "</span>" +
      '<span class="fomc-pill nfp-pill-ur">失业率 ' + esc(pct(m.unemploymentRate)) + '</span><span class="muted small">就业表现：' + esc(strengthLabel(st)) + "</span></div>" +
      '<div class="fomc-dec-grid nfp-dec-grid">' +
      '<div><span class="k">新增非农（首次公布）</span><b>' + esc(changeText(m)) + "</b></div>" +
      '<div><span class="k">新增非农（BLS 最新修正）</span><b>' + (m.payrollChangeRevisedK !== null && m.payrollChangeRevisedK !== undefined ? esc(fmtWan(m.payrollChangeRevisedK) + "（" + fmtK(m.payrollChangeRevisedK) + "）") : "—") + "</b></div>" +
      '<div><span class="k">失业率</span><b>' + esc(revPairPct(m.unemploymentRate, al.unemploymentRate, false)) + "</b></div>" +
      '<div><span class="k">平均时薪</span><b>' + esc(revPairUsd(m.aheLevel, al.aheLevel)) + "</b></div>" +
      '<div><span class="k">平均时薪环比</span><b>' + esc(m.aheMomLittleChanged && (al.aheMomPct === null || al.aheMomPct === undefined || Math.abs(al.aheMomPct) < 0.05) ? "基本持平" : revPairPct(m.aheMomPct, al.aheMomPct, true)) + "</b></div>" +
      '<div><span class="k">平均时薪同比</span><b>' + esc(revPairPct(m.aheYoyPct, al.aheYoyPct, true)) + "</b></div>" +
      '<div><span class="k">劳动参与率</span><b>' + esc(revPairPct(m.lfpr, al.lfpr, false)) + "</b></div>" +
      '<div><span class="k">公布时间</span><b>' + esc(bjText(m)) + "</b></div>" +
      "</div>" +
      '<div class="em-summary">' + esc(m.summaryZh || "") + "</div></div>";
    h += '<section class="em-sec"><h4>中文核心要点<span class="muted small">（依据 BLS 官方英文新闻稿自动整理）</span></h4><dl class="fomc-takeaways">' +
      (m.takeawaysZh || []).map(function (t) { return "<dt>" + esc(t.topic) + "</dt><dd>" + esc(t.text) + "</dd>"; }).join("") +
      (m.revisionsEn ? '<dt>前值修正（英文原文）</dt><dd lang="en">' + esc(m.revisionsEn) + '</dd>' : '') +
      "</dl></section>";
    if (m.archiveSnapshotUrl) {
      h += '<div class="ia-disclosure">来源说明：本期英文新闻稿因 bls.gov 网页端返回 403，经由 <b>Internet Archive 保存的 BLS 官方页面快照</b>解析；修正值直连 BLS 官方公共数据 API。</div>';
    }
    if (revisedDiffers(m)) h += '<p class="muted small">说明：BLS 会在随后报告及年度基准修订中修正前值；“初值”为当期新闻稿数字，“BLS 最新修正”为 BLS API 当前数据。</p>';
    h += '<div class="em-actions">' + linkBtn("BLS 官方新闻稿", m.releaseUrl, true) +
      (m.archiveSnapshotUrl ? linkBtn("Internet Archive 官方快照", m.archiveSnapshotUrl) : "") +
      linkBtn("BLS 发布日程", SCHED_URL) + linkBtn("BLS 就业报告存档", ARCH_URL) + "</div>";
    return h;
  }
  function englishText(m) { return (m.excerptEn || []).join("\n\n"); }
  function releasedEn(m) {
    var h = '<div class="em-en-title" lang="en">' + esc((m.excerptEn && m.excerptEn[0]) || m.title) + " — released " + esc(m.releaseDate) + "</div>";
    h += '<p class="muted small" lang="en">Transmission embargoed until 8:30 a.m. (ET) on the release date.</p>';
    h += '<div class="fomc-en" lang="en">' + (m.excerptEn || []).map(function (p, i) {
      return i === 0 ? "" : "<p>" + esc(p) + "</p>";
    }).join("") + "</div>";
    h += '<div class="table-wrap"><table class="em-table em-meta"><tbody>' +
      '<tr><td>官方新闻稿</td><td class="em-url" lang="en">' + esc(m.releaseUrl || "—") + "</td></tr>" +
      '<tr><td>发布日程</td><td class="em-url" lang="en">' + esc(SCHED_URL) + "</td></tr>" +
      "</tbody></table></div>";
    h += '<div class="em-actions">' + linkBtn("打开 BLS 官方英文新闻稿", m.releaseUrl, true) + (m.archiveSnapshotUrl ? linkBtn("Internet Archive 官方快照", m.archiveSnapshotUrl) : "") + linkBtn("BLS 发布日程", SCHED_URL) +
      '<button type="button" class="btn" data-nfp-copy>复制英文原文</button>' +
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
      '<div><span class="k">北京公布时间</span><b>' + esc(slash(m.beijing.beijingDate) + ' ' + m.beijing.beijingTime) + "</b></div>" +
      '<div><span class="k">倒计时</span><b>' + esc(isPending(m) ? "数据待发布" : !isFinite(d) ? "待定" : d <= 0 ? "今天" : d + " 天") + "</b></div>" +
      "</div>" +
      '<div class="fomc-pending fomc-pending-lg">' + (isPending(m) ? "已到公布时间，官方数据待同步" : "暂时未公布数据") + "</div></div>" +
      '<div class="em-actions">' + linkBtn("BLS 官方发布日程", SCHED_URL, true) + (data.scheduleArchiveUrl ? linkBtn("Internet Archive 日程快照", data.scheduleArchiveUrl) : "") + "</div>";
  }
  function renderModal() {
    if (!modalState) return;
    var m = byId(modalState.id);
    if (!m) return;
    modal.querySelector("#nfp-modal-title").textContent = "美国非农 · " + m.title;
    modal.querySelector("#nfp-modal-sub").textContent = "公布：" + usText(m) + " · " + bjText(m) + (isReleased(m) ? " · 新增 " + fmtK(m.payrollChangeK) + " · 失业率 " + pct(m.unemploymentRate) : " · 未公布");
    var tabs = modal.querySelector("#nfp-modal-tabs");
    var body = modal.querySelector("#nfp-modal-body");
    if (isReleased(m)) {
      tabs.hidden = false;
      tabs.innerHTML = [["zh", "中文核心要点"], ["en", "英文原件留存"]].map(function (t) {
        return '<button type="button" role="tab" data-nfp-tab="' + t[0] + '" aria-selected="' + (modalState.tab === t[0]) + '">' + t[1] + "</button>";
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
    var card = document.getElementById("nfp-card-" + id);
    if (!card) return false;
    card.scrollIntoView({ behavior: "smooth", block: "center" });
    card.classList.remove("fomc-flash");
    void card.offsetWidth;
    card.classList.add("fomc-flash");
    setTimeout(function () { card.classList.remove("fomc-flash"); }, 1800);
    return true;
  }

  document.addEventListener("click", function (e) {
    var t = e.target.closest && e.target.closest("[data-nfp-filter],[data-nfp-card],[data-nfp-node],[data-nfp-close],[data-nfp-tab],[data-nfp-copy],[data-nfp-collapse],[data-mch-nfp-mode]");
    if (!t) return;
    if (t.hasAttribute("data-mch-nfp-mode")) {
      var nextM = t.getAttribute("data-mch-nfp-mode");
      if (nextM === "initial" || nextM === "revised") {
        chartMode = nextM;
        var slot = t.closest("[data-nfp]");
        var ch = slot && slot.querySelector(".mch-slot");
        if (ch && data) ch.outerHTML = chartHtml();
      }
      return;
    }
    if (t.hasAttribute("data-nfp-close")) { closeModal(); return; }
    if (t.hasAttribute("data-nfp-tab")) { if (modalState) { modalState.tab = t.getAttribute("data-nfp-tab"); renderModal(); } return; }
    if (t.hasAttribute("data-nfp-copy")) { if (modalState) { var mm = byId(modalState.id); if (mm) copyText(englishText(mm), modal.querySelector(".em-copy-status")); } return; }
    if (t.hasAttribute("data-nfp-collapse")) { toggleCollapse(t.getAttribute("data-nfp-collapse")); return; }
    if (t.hasAttribute("data-nfp-filter")) {
      ui[t.getAttribute("data-nfp-filter")] = t.getAttribute("data-val");
      var box = t.closest("[data-nfp]");
      if (!box) return;
      if (t.getAttribute("data-nfp-filter") === "year") paint(box);
      else repaintCards(box);
      return;
    }
    var id = t.getAttribute("data-nfp-card") || t.getAttribute("data-nfp-node");
    var m = byId(id);
    if (!m) return;
    if (t.hasAttribute("data-nfp-node")) {
      var host = t.closest("[data-nfp]");
      if (!match(m) && host) { // 节点被筛选隐藏时，放宽筛选使其可见
        if (ui.year !== "all" && String(m.year) !== ui.year) ui.year = "all";
        ui.status = "all"; ui.kind = "all";
        paint(host);
      }
      var grp = isReleased(m) ? "held" : "upcoming";
      if (collapsed[grp]) {
        collapsed[grp] = false;
        saveCollapse();
        document.querySelectorAll("[data-nfp]").forEach(function (box) { repaintCards(box); });
      }
      highlight(id);
      document.querySelectorAll(".fomc-node.is-active[data-nfp-node]").forEach(function (n) { n.classList.remove("is-active"); });
      var allNodes = (host || document).querySelectorAll("[data-nfp-node]");
      for (var ni = 0; ni < allNodes.length; ni++) {
        if (allNodes[ni].getAttribute("data-nfp-node") === String(id)) { allNodes[ni].classList.add("is-active"); break; }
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
    if (m === "nfp") return moduleHtml();
    return prevModule ? prevModule(m, s) : "";
  };
  var prevAfter = H.afterRender;
  H.afterRender = function (s, info) {
    if (prevAfter) prevAfter(s, info);
    var boxes = document.querySelectorAll("[data-nfp]");
    if (!boxes.length) return;
    load().then(function () {
      for (var i = 0; i < boxes.length; i++) if (boxes[i].isConnected) paint(boxes[i]);
    }, function (err) {
      for (var i = 0; i < boxes.length; i++) if (boxes[i].isConnected) boxes[i].innerHTML = '<div class="search-note">无法加载 data/nfp.json（' + esc(err.message) + '）。可直接查看 <a href="' + esc(SCHED_URL) + '" target="_blank" rel="noopener noreferrer">BLS 官方发布日程 ↗</a>。</div>';
    });
  };

  window.StockNfp = { reload: function () { data = null; loading = null; return load(true); }, open: openModal, close: closeModal, ui: ui, getData: function () { return data; } };
})();
