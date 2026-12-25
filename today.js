/* 今日关注（默认首屏）：聚合当天与近期最需要关注的宏观公布、自选财报日程、行情异动、持仓当日盈亏、近 48 小时新闻与 SEC 公告。
 * 纯静态实现，全部基于已有官方/行情数据源，零杜撰；点击任意卡片直达对应详情。 */
(function () {
  "use strict";

  var SD = window.StockDash;
  if (!SD) return;
  var esc = SD.esc;
  var isNum = SD.isNum;

  var MOVE_ALERT_PCT = 3.0;     // 单日涨跌幅 >= 3% 触发重点异动标记
  var NEAR_52W_RATIO = 0.05;    // 距 52 周高/低点 <= 5% 触发逼近标记
  var UPCOMING_DAYS = 7;        // 重点日程窗口：未来 7 天
  var NEWS_RECENT_DAYS = 2;     // 近 48 小时新闻窗口（2 个自然日内）
  var SEC_RECENT_DAYS = 14;     // SEC 近期重要公告窗口（14 天内）

  var FORM_ZH = {
    "10-K": "年报", "10-K/A": "年报修订", "10-KT": "过渡年报",
    "10-Q": "季报", "10-Q/A": "季报修订", "10-QT": "过渡季报",
    "8-K": "重大公告", "8-K/A": "重大公告修订",
    "20-F": "外国年报", "20-F/A": "外国年报修订",
    "6-K": "外国公告", "6-K/A": "外国公告修订",
    "40-F": "加拿大年报"
  };
  var ITEM_ZH = {
    "1.01": "重大协议", "2.01": "资产收购/处置", "2.02": "业绩公告",
    "2.03": "新增债务", "2.05": "重组费用", "2.06": "资产减值",
    "4.02": "财报重述", "5.01": "控制权变更", "5.02": "高管/董事变动",
    "5.07": "股东投票", "7.01": "公平披露(FD)", "8.01": "其他重大事件"
  };
  var TYPE_META = {
    FOMC: { label: "美联储 FOMC", cls: "mc-b-fomc", macroSub: "fomc" },
    NFP: { label: "美国非农", cls: "mc-b-nfp", macroSub: "nfp" },
    CPI: { label: "美国 CPI", cls: "mc-b-cpi", macroSub: "cpi" },
    PCE: { label: "美国 PCE", cls: "mc-b-pce", macroSub: "pce" },
    EARNINGS: { label: "预计财报", cls: "mc-b-earn", macroSub: "" }
  };

  var macroState = { loaded: false, loading: false, events: [], error: "" };
  var secState = { loaded: false, loading: false, data: null, error: "" };
  var hostEl = null;

  function safeUrl(u) {
    if (SD.safeUrl) return SD.safeUrl(u);
    return /^https?:\/\//i.test(String(u || "")) ? String(u) : "#";
  }

  function isTodayActive() {
    return !!(SD && SD.state && SD.state.tab === "today");
  }

  // ---------------------------------------------------------------- 日期与时区工具（统一北京时间 UTC+8）
  function bjToday() {
    try {
      var s = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit"
      }).format(new Date());
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    } catch (e) {}
    return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  }

  function bjHeaderDate(todayStr) {
    var parts = todayStr.split("-");
    var d = new Date(Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])));
    var w = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][d.getUTCDay()] || "";
    return Number(parts[0]) + "年" + Number(parts[1]) + "月" + Number(parts[2]) + "日 " + w + "（北京时间）";
  }

  function dateDayNum(ymd) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd || ""));
    if (!m) return NaN;
    return Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86400000);
  }

  function diffDays(targetYmd, baseYmd) {
    var a = dateDayNum(targetYmd), b = dateDayNum(baseYmd);
    return isFinite(a) && isFinite(b) ? (a - b) : NaN;
  }

  function fmtMonthDay(ymd) {
    var m = /^\d{4}-(\d{2})-(\d{2})/.exec(String(ymd || ""));
    return m ? Number(m[1]) + "月" + Number(m[2]) + "日" : String(ymd || "—");
  }

  function fmtCountdown(ev, todayStr) {
    if (ev.published) return "已公布";
    var now = Date.now();
    if (!ev.dateOnly && isNum(ev.ts)) {
      var ms = ev.ts - now;
      if (ms <= 0) return "已到公布时间，待同步";
      var mins = Math.floor(ms / 60000);
      var hrs = Math.floor(mins / 60);
      var days = Math.floor(hrs / 24);
      if (days >= 1) return days + " 天 " + (hrs % 24) + " 小时后";
      if (hrs >= 1) return hrs + " 小时 " + (mins % 60) + " 分钟后";
      return Math.max(1, mins) + " 分钟后";
    }
    var dd = diffDays(ev.beijingDate, todayStr);
    if (!isFinite(dd)) return "待公布";
    if (dd === 0) return "就在今天";
    if (dd === 1) return "明天";
    if (dd > 1) return dd + " 天后";
    return "近期";
  }

  function fmtMoney(v, cur) {
    if (!isNum(v)) return "—";
    var sym = cur === "HKD" ? "HK$" : cur === "KRW" ? "₩" : cur === "CNY" ? "CN¥" : "$";
    var abs = Math.abs(v);
    var sign = v < 0 ? "−" : "";
    if (cur === "KRW") {
      if (abs >= 1e8) return sign + sym + (abs / 1e8).toFixed(2) + "亿";
      return sign + sym + Math.round(abs).toLocaleString("en-US");
    }
    if (abs >= 1e6) return sign + sym + (abs / 1e6).toFixed(2) + "M";
    return sign + sym + abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function fmtSignedMoney(v, cur) {
    if (!isNum(v)) return "—";
    if (v > 0) return "+" + fmtMoney(v, cur);
    return fmtMoney(v, cur);
  }

  function fmtSecUrl(cik, acc, doc) {
    var cikNum = String(parseInt(cik, 10) || "");
    var accClean = String(acc || "").replace(/-/g, "");
    if (!cikNum || !accClean) return "https://www.sec.gov/edgar/searchedgar/companysearch";
    var file = String(doc || "");
    if (file.indexOf("/") >= 0) file = file.split("/").pop();
    return "https://www.sec.gov/Archives/edgar/data/" + encodeURIComponent(cikNum) + "/" + encodeURIComponent(accClean) + "/" + encodeURIComponent(file);
  }

  // ---------------------------------------------------------------- 数据加载（复用已有共享缓存）
  function ensureMacroEvents() {
    if (macroState.loaded || macroState.loading) return;
    if (!window.StockMacroCalendar || typeof window.StockMacroCalendar.loadAll !== "function") return;
    macroState.loading = true;
    macroState.error = "";
    window.StockMacroCalendar.loadAll().then(function (cache) {
      macroState.loading = false;
      macroState.loaded = true;
      macroState.events = (cache && Array.isArray(cache.events)) ? cache.events.slice() : [];
      redrawIfActive();
    }).catch(function (err) {
      macroState.loading = false;
      macroState.error = (err && err.message) || "加载宏观与财报日程失败";
      redrawIfActive();
    });
  }

  function ensureSecFilings() {
    if (secState.loaded || secState.loading) return;
    secState.loading = true;
    secState.error = "";
    fetch("data/sec_filings.json", { cache: "no-cache" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }).then(function (d) {
      secState.loading = false;
      secState.loaded = true;
      secState.data = d || { ciks: {} };
      redrawIfActive();
    }).catch(function (err) {
      // 失败不永久锁死，允许切回或点击重试
      secState.loading = false;
      secState.error = (err && err.message) || "加载 SEC 公告快照失败";
      redrawIfActive();
    });
  }

  function triggerLiveData() {
    var activeRows = (SD.state.stocks || []).filter(function (s) { return !s.preview; });
    var dynRows = activeRows.filter(function (s) { return s.dynamic; });
    if (dynRows.length && window.StockDashHooks && window.StockDashHooks.ensureOverviewData) {
      window.StockDashHooks.ensureOverviewData(dynRows);
    }
    if (window.StockPortfolio && window.StockPortfolio.heldNeedingQuotes && window.StockDashHooks && window.StockDashHooks.ensureHeldQuotes) {
      window.StockDashHooks.ensureHeldQuotes(window.StockPortfolio.heldNeedingQuotes());
    }
    var heldTickers = window.StockPortfolio && window.StockPortfolio.getAll ? Object.keys(window.StockPortfolio.getAll()) : [];
    if (window.StockLiveQuotes) {
      window.StockLiveQuotes.ensure(activeRows.map(function (x) { return x.ticker; }).concat(heldTickers));
    }
  }

  // ---------------------------------------------------------------- 数据聚合计算
  function collectEvents(todayStr) {
    var list = macroState.events || [];
    var todayEvs = [];
    var weekEvs = [];
    var nextMacro = null;
    var nextEarn = null;

    list.forEach(function (ev) {
      if (!ev || !ev.beijingDate) return;
      var dd = diffDays(ev.beijingDate, todayStr);
      if (!isFinite(dd)) return;
      if (dd === 0) {
        todayEvs.push(ev);
      } else if (dd > 0 && dd <= UPCOMING_DAYS) {
        weekEvs.push(ev);
      }
      if (!ev.published && dd >= 0) {
        if (ev.type === "EARNINGS") {
          if (!nextEarn || ev.beijingDate < nextEarn.beijingDate) nextEarn = ev;
        } else {
          var evTs = isNum(ev.ts) ? ev.ts : Date.parse(ev.beijingDate + "T23:59:59+08:00");
          var curTs = nextMacro ? (isNum(nextMacro.ts) ? nextMacro.ts : Date.parse(nextMacro.beijingDate + "T23:59:59+08:00")) : Infinity;
          if (evTs < curTs) nextMacro = ev;
        }
      }
    });

    function sortByTime(a, b) {
      if (a.beijingDate !== b.beijingDate) return a.beijingDate < b.beijingDate ? -1 : 1;
      return (a.beijingTime || "99:99") < (b.beijingTime || "99:99") ? -1 : 1;
    }
    todayEvs.sort(sortByTime);
    weekEvs.sort(sortByTime);
    return { today: todayEvs, week: weekEvs, nextMacro: nextMacro, nextEarn: nextEarn };
  }

  function collectMovers() {
    var activeRows = (SD.state.stocks || []).filter(function (s) { return !s.preview; });
    var holdingsMap = window.StockPortfolio && window.StockPortfolio.getAll ? window.StockPortfolio.getAll() : {};
    var items = [];
    var seen = {};

    function pushItem(s, isHeld) {
      var tk = s.ticker;
      if (!tk || seen[tk]) return;
      seen[tk] = true;
      var baseM = SD.overviewMetricOf ? SD.overviewMetricOf(s) : { price: s.price, currency: s.currency, dayPct: s.dayPct, lastCloseDate: s.lastCloseDate };
      var m = SD.withLiveQuote ? SD.withLiveQuote(s, baseM) : baseM;
      var tags = [];
      var score = 0;
      if (isNum(m.dayPct)) {
        var absPct = Math.abs(m.dayPct);
        score += absPct * 10;
        if (m.dayPct >= MOVE_ALERT_PCT) {
          tags.push({ text: "大涨 ≥" + MOVE_ALERT_PCT + "%", cls: "td-tag-up" });
          score += 50;
        } else if (m.dayPct <= -MOVE_ALERT_PCT) {
          tags.push({ text: "大跌 ≤-" + MOVE_ALERT_PCT + "%", cls: "td-tag-down" });
          score += 50;
        }
      }
      if (isNum(m.price) && isNum(s.hi52) && s.hi52 > 0 && (s.hi52 - m.price) / s.hi52 <= NEAR_52W_RATIO) {
        tags.push({ text: m.price >= s.hi52 ? "创52周新高" : "逼近52周高点", cls: "td-tag-warn" });
        score += 30;
      } else if (isNum(m.price) && isNum(s.lo52) && s.lo52 > 0 && (m.price - s.lo52) / s.lo52 <= NEAR_52W_RATIO) {
        tags.push({ text: m.price <= s.lo52 ? "创52周新低" : "逼近52周低点", cls: "td-tag-info" });
        score += 30;
      }
      if (isHeld) {
        tags.unshift({ text: "持仓", cls: "td-tag-held" });
        score += 5;
      }
      items.push({
        ticker: tk,
        name: s.name || tk,
        currency: m.currency || s.currency || "USD",
        price: m.price,
        dayPct: m.dayPct,
        quoteKind: m.quoteKind || "",
        quoteTime: m.quoteTime || m.lastCloseDate || "",
        isHeld: isHeld,
        hasAlert: tags.some(function (t) { return t.cls !== "td-tag-held"; }),
        tags: tags,
        score: score
      });
    }

    activeRows.forEach(function (s) {
      pushItem(s, !!holdingsMap[s.ticker]);
    });

    // 若有持仓股不在自选，也一并纳入异动监测
    Object.keys(holdingsMap).forEach(function (tk) {
      if (seen[tk]) return;
      var h = holdingsMap[tk];
      var lq = window.StockLiveQuotes && window.StockLiveQuotes.get ? window.StockLiveQuotes.get(tk) : null;
      var fakeStock = { ticker: tk, name: h.name || tk, currency: h.currency || "USD", price: lq ? lq.price : null, dayPct: lq ? lq.pct : null };
      pushItem(fakeStock, true);
    });

    items.sort(function (a, b) {
      if (a.hasAlert !== b.hasAlert) return a.hasAlert ? -1 : 1;
      if (b.score !== a.score) return b.score - a.score;
      return String(a.ticker).localeCompare(String(b.ticker));
    });

    var alerts = items.filter(function (x) { return x.hasAlert; });
    return { all: items, alerts: alerts };
  }

  function collectNews(todayStr) {
    var activeRows = (SD.state.stocks || []).filter(function (s) { return !s.preview; });
    var all = [];
    var seenUrl = {};
    activeRows.forEach(function (s) {
      (s.news || []).forEach(function (n) {
        if (!n || !n.title) return;
        var key = (n.url || n.title) + "|" + s.ticker;
        if (seenUrl[key]) return;
        seenUrl[key] = true;
        var dd = diffDays(todayStr, n.date); // 距今天数，0 = 今天，1 = 昨天
        all.push({
          ticker: s.ticker,
          stockName: s.name || s.ticker,
          date: n.date || "",
          ageDays: isFinite(dd) ? dd : 999,
          cat: n.cat || "",
          title: n.title,
          source: n.source || "",
          url: n.url || ""
        });
      });
    });
    all.sort(function (a, b) {
      if (a.date !== b.date) return a.date > b.date ? -1 : 1;
      return 0;
    });
    var recent = all.filter(function (x) { return x.ageDays >= -1 && x.ageDays <= NEWS_RECENT_DAYS; });
    if (recent.length) {
      return { items: recent.slice(0, 10), isRecent: true, recentCount: recent.length };
    }
    return { items: all.slice(0, 6), isRecent: false, recentCount: 0 };
  }

  function collectSecFilings(todayStr) {
    if (!secState.loaded || !secState.data || !secState.data.ciks) {
      return { items: [], recentCount: 0, fallback: false };
    }
    var activeRows = (SD.state.stocks || []).filter(function (s) { return !s.preview; });
    var cikToStock = {};
    activeRows.forEach(function (s) {
      var cik = s.secFilings && s.secFilings.cik;
      if (cik) cikToStock[String(cik)] = s;
    });
    var ciksMap = secState.data.ciks;
    var all = [];
    Object.keys(cikToStock).forEach(function (cik) {
      var s = cikToStock[cik];
      var entry = ciksMap[cik];
      if (!entry || !Array.isArray(entry.f)) return;
      entry.f.forEach(function (r) {
        // r: [form, filed, reportDate, acc, doc, items, desc]
        var form = String(r[0] || "").toUpperCase();
        if (!FORM_ZH[form]) return;
        var filed = String(r[1] || "");
        var age = diffDays(todayStr, filed);
        var itemsStr = String(r[5] || "");
        var itemNotes = itemsStr.split(",").map(function (it) {
          it = it.trim();
          return ITEM_ZH[it] ? it + " " + ITEM_ZH[it] : "";
        }).filter(Boolean).slice(0, 2).join(" · ");
        all.push({
          ticker: s.ticker,
          stockName: s.name || s.ticker,
          cik: cik,
          form: form,
          formZh: FORM_ZH[form] || form,
          filed: filed,
          reportDate: String(r[2] || ""),
          ageDays: isFinite(age) ? age : 999,
          itemNotes: itemNotes,
          url: fmtSecUrl(cik, r[3], r[4])
        });
      });
    });
    all.sort(function (a, b) {
      if (a.filed !== b.filed) return a.filed > b.filed ? -1 : 1;
      return 0;
    });
    var recent = all.filter(function (x) { return x.ageDays >= -1 && x.ageDays <= SEC_RECENT_DAYS; });
    if (recent.length) {
      return { items: recent.slice(0, 8), recentCount: recent.length, fallback: false };
    }
    return { items: all.slice(0, 5), recentCount: 0, fallback: true };
  }

  // ---------------------------------------------------------------- 视图渲染
  function eventRowHtml(ev, todayStr, isToday) {
    var tm = TYPE_META[ev.type] || { label: ev.type, cls: "mc-b-fomc", macroSub: "" };
    var dd = diffDays(ev.beijingDate, todayStr);
    var whenTxt = isToday
      ? ("今日 " + (ev.beijingTime ? ev.beijingTime + " 北京时间" : "（具体时间以官方为准）"))
      : (fmtMonthDay(ev.beijingDate) + (ev.beijingTime ? " " + ev.beijingTime : "") + (dd === 1 ? " · 明天" : dd > 1 ? " · " + dd + "天后" : ""));
    var statusTxt = fmtCountdown(ev, todayStr);
    var metricsHtml = "";
    if (ev.published && ev.metrics && ev.metrics.length) {
      metricsHtml = '<div class="td-ev-metrics">' + ev.metrics.slice(0, 3).map(function (mt) {
        return '<span class="td-ev-m"><span class="k">' + esc(mt.label) + '</span> <b>' + esc(mt.value) + "</b></span>";
      }).join("") + "</div>";
    }
    var actionAttr = ev.type === "EARNINGS" && ev.ticker
      ? ' data-td-stock="' + esc(ev.ticker) + '" data-td-sub="earnings"'
      : ' data-td-event="' + esc(ev.id) + '"';
    var rightHint = ev.type === "EARNINGS" ? "看个股财报 →" : "看详情 →";

    return '<div class="td-ev-row' + (isToday ? " is-today" : "") + (ev.published ? " is-pub" : "") + '" role="button" tabindex="0"' + actionAttr + '>' +
      '<div class="td-ev-main">' +
        '<div class="td-ev-top">' +
          '<span class="mc-badge ' + esc(tm.cls) + '">' + esc(tm.label) + "</span>" +
          (isToday ? '<span class="td-pill-now">今日重点</span>' : "") +
          '<span class="td-ev-when">' + esc(whenTxt) + "</span>" +
          '<span class="td-ev-cd' + (ev.published ? " is-done" : "") + '">' + esc(statusTxt) + "</span>" +
        "</div>" +
        '<div class="td-ev-title">' + esc(ev.title) + "</div>" +
        metricsHtml +
      "</div>" +
      '<div class="td-ev-go">' + esc(rightHint) + "</div>" +
    "</div>";
  }

  function renderScheduleSection(evData, todayStr) {
    var head = '<div class="td-sec-head"><div><h3>今日与近 7 日重点日程</h3>' +
      '<span class="muted small">美联储 FOMC · 非农 · CPI · PCE（北京时间）与自选股预计财报日</span></div>' +
      '<button type="button" class="btn td-more-btn" data-td-tab="calendar">完整事件日历 →</button></div>';

    if (macroState.loading && !macroState.loaded) {
      return '<section class="card td-section">' + head + '<p class="muted small" style="margin:0">正在加载宏观与财报日程…</p></section>';
    }
    if (macroState.error && !macroState.events.length) {
      return '<section class="card td-section">' + head + '<div class="search-note">宏观与财报日程加载失败（' + esc(macroState.error) + '）。<button type="button" class="btn" data-td-retry-macro="1" style="margin-left:8px">重试</button></div></section>';
    }

    var h = head;
    if (evData.today.length) {
      h += '<div class="td-sub-lbl">今日重点（' + evData.today.length + " 项）</div>";
      h += '<div class="td-ev-list">' + evData.today.map(function (ev) { return eventRowHtml(ev, todayStr, true); }).join("") + "</div>";
    }
    if (evData.week.length) {
      h += '<div class="td-sub-lbl" style="margin-top:' + (evData.today.length ? "12px" : "0") + '">未来 7 天日程（' + evData.week.length + " 项）</div>";
      h += '<div class="td-ev-list">' + evData.week.map(function (ev) { return eventRowHtml(ev, todayStr, false); }).join("") + "</div>";
    }
    if (!evData.today.length && !evData.week.length) {
      h += '<div class="td-quiet-note">今天与未来 7 天暂无重大宏观公布或自选财报，以下为距离最近的关键节点倒计时：</div>';
      var fallbacks = [];
      if (evData.nextMacro) fallbacks.push(evData.nextMacro);
      if (evData.nextEarn) fallbacks.push(evData.nextEarn);
      if (fallbacks.length) {
        h += '<div class="td-ev-list">' + fallbacks.map(function (ev) { return eventRowHtml(ev, todayStr, false); }).join("") + "</div>";
      } else {
        h += '<p class="muted small" style="margin:6px 0 0">暂无待公布的日程记录。</p>';
      }
    } else if (!evData.today.length) {
      h += '<p class="muted small" style="margin:8px 0 0">今天暂无宏观公布或自选财报，上方已自动展示未来 7 天即将到来的节点。</p>';
    }
    return '<section class="card td-section">' + h + "</section>";
  }

  function renderPortfolioStrip() {
    if (!window.StockPortfolio || typeof window.StockPortfolio.computeGroups !== "function") return "";
    var groups = window.StockPortfolio.computeGroups();
    if (!groups || !groups.length) return "";
    var chips = groups.map(function (g) {
      var dayCls = isNum(g.totalDayPnl) ? (SD.pctClass ? SD.pctClass(g.totalDayPnl) : "") : "";
      var pnlCls = isNum(g.totalPnl) ? (SD.pctClass ? SD.pctClass(g.totalPnl) : "") : "";
      return '<div class="td-pf-item">' +
        '<span class="td-pf-cur">' + esc(g.label) + '（' + g.items.length + ' 只）</span>' +
        '<span class="td-pf-kv"><span class="k">当日盈亏</span> <b class="' + esc(dayCls) + '">' + esc(g.hasDayPnl ? fmtSignedMoney(g.totalDayPnl, g.currency) : "—") + '</b></span>' +
        '<span class="td-pf-kv"><span class="k">总市值</span> <b>' + esc(g.hasAnyPrice ? fmtMoney(g.totalMkt, g.currency) : "—") + '</b></span>' +
        '<span class="td-pf-kv"><span class="k">累计浮盈亏</span> <b class="' + esc(pnlCls) + '">' + esc(isNum(g.totalPnl) ? fmtSignedMoney(g.totalPnl, g.currency) + (isNum(g.totalPnlPct) ? " (" + SD.fmtPct(g.totalPnlPct) + ")" : "") : "—") + '</b></span>' +
      "</div>";
    }).join("");
    return '<div class="td-pf-strip">' +
      '<div class="td-pf-hd"><b>持仓当日速览</b><button type="button" class="btn td-more-btn" data-td-tab="overview">持仓明细 →</button></div>' +
      '<div class="td-pf-grid">' + chips + "</div>" +
    "</div>";
  }

  function renderMoversSection(movers) {
    var head = '<div class="td-sec-head"><div><h3>自选与持仓今日异动</h3>' +
      '<span class="muted small">自动标记单日波动 ≥' + MOVE_ALERT_PCT + '% 或逼近 52 周高/低点的标的；接入腾讯实时报价</span></div>' +
      '<button type="button" class="btn td-more-btn" data-td-tab="overview">全部对比 →</button></div>';

    var pfHtml = renderPortfolioStrip();
    var h = head + pfHtml;

    if (!movers.all.length) {
      return '<section class="card td-section">' + h + '<p class="muted small" style="margin:0">暂无自选股或持仓记录。</p></section>';
    }

    if (!movers.alerts.length) {
      h += '<div class="td-quiet-note">今日自选与持仓暂无 ≥' + MOVE_ALERT_PCT + '% 大幅异动或 52 周极值触发，以下按当日波动幅度排序速览：</div>';
    } else {
      h += '<div class="td-sub-lbl">触发异动提醒（' + movers.alerts.length + ' 只） · 其余标的按波动幅度紧随其后</div>';
    }

    var cards = movers.all.map(function (it) {
      var pCls = isNum(it.dayPct) && SD.pctClass ? SD.pctClass(it.dayPct) : "";
      var priceTxt = SD.fmtPrice ? SD.fmtPrice(it.price, it.currency) : (isNum(it.price) ? String(it.price) : "—");
      var pctTxt = SD.fmtPct ? SD.fmtPct(it.dayPct) : (isNum(it.dayPct) ? it.dayPct.toFixed(2) + "%" : "—");
      var tagHtml = it.tags.map(function (tg) {
        return '<span class="td-tag ' + esc(tg.cls) + '">' + esc(tg.text) + "</span>";
      }).join("");
      var srcLabel = it.quoteKind === "live" ? "实时" : "收盘";
      return '<button type="button" class="td-mover' + (it.hasAlert ? " is-alert" : "") + '" data-td-stock="' + esc(it.ticker) + '" data-td-sub="market">' +
        '<div class="td-mover-top">' +
          '<div class="td-mover-id"><b>' + esc(it.name) + '</b><span class="muted small">' + esc(it.ticker) + "</span></div>" +
          '<div class="td-mover-pct ' + esc(pCls) + '">' + esc(pctTxt) + "</div>" +
        "</div>" +
        '<div class="td-mover-mid">' +
          '<span class="td-mover-px">' + esc(priceTxt) + "</span>" +
          '<span class="td-mover-src">' + esc(srcLabel) + (it.quoteTime ? " · " + esc(String(it.quoteTime).slice(5, 16)) : "") + "</span>" +
        "</div>" +
        (tagHtml ? '<div class="td-mover-tags">' + tagHtml + "</div>" : "") +
      "</button>";
    }).join("");

    h += '<div class="td-movers-grid">' + cards + "</div>";
    return '<section class="card td-section">' + h + "</section>";
  }

  function renderNewsCard(newsData) {
    var sub = newsData.isRecent
      ? "近 48 小时内共 " + newsData.recentCount + " 条自选相关更新"
      : "近 48 小时暂无新资讯，以下为最近更新";
    var h = '<div class="td-sec-head"><div><h3>最新重要资讯</h3><span class="muted small">' + esc(sub) + "</span></div></div>";
    if (!newsData.items.length) {
      return '<section class="card td-section">' + h + '<p class="muted small" style="margin:0">暂无自选股新闻数据。</p></section>';
    }
    h += '<ul class="td-feed">' + newsData.items.map(function (n) {
      var ageTag = n.ageDays <= 0 ? '<span class="td-pill-now">今日</span>' : (n.ageDays === 1 ? '<span class="td-pill-soft">昨日</span>' : "");
      return '<li class="td-feed-item">' +
        '<div class="td-feed-meta">' +
          '<button type="button" class="td-stk-chip" data-td-stock="' + esc(n.ticker) + '" data-td-sub="filings">' + esc(n.stockName) + "</button>" +
          ageTag +
          (n.cat ? '<span class="td-cat">' + esc(n.cat) + "</span>" : "") +
          '<span class="muted small">' + esc(n.date) + (n.source ? " · " + esc(n.source) : "") + "</span>" +
        "</div>" +
        '<a class="td-feed-title" href="' + esc(safeUrl(n.url)) + '" target="_blank" rel="noopener noreferrer">' + esc(n.title) + " ↗</a>" +
      "</li>";
    }).join("") + "</ul>";
    return '<section class="card td-section">' + h + "</section>";
  }

  function renderSecCard(secData) {
    var sub = secState.loading && !secState.loaded
      ? "正在读取 SEC EDGAR 官方公告快照…"
      : secState.error
        ? "SEC 公告快照加载失败"
        : secData.fallback
          ? "近 " + SEC_RECENT_DAYS + " 天无新提交，以下为自选美股最近披露"
          : "自选美股近 " + SEC_RECENT_DAYS + " 天内共 " + secData.recentCount + " 份重要申报";
    var h = '<div class="td-sec-head"><div><h3>SEC 近期重要公告</h3><span class="muted small">' + esc(sub) + "</span></div></div>";

    if (secState.loading && !secState.loaded) {
      return '<section class="card td-section">' + h + '<p class="muted small" style="margin:0">加载中…</p></section>';
    }
    if (secState.error && !secState.loaded) {
      return '<section class="card td-section">' + h + '<div class="search-note">无法加载 data/sec_filings.json（' + esc(secState.error) + '）。<button type="button" class="btn" data-td-retry-sec="1" style="margin-left:8px">重试</button></div></section>';
    }
    if (!secData.items.length) {
      return '<section class="card td-section">' + h + '<p class="muted small" style="margin:0">当前自选股中暂无 SEC 公告记录（仅美股向 SEC EDGAR 申报）。</p></section>';
    }
    h += '<ul class="td-feed">' + secData.items.map(function (f) {
      var isNew = f.ageDays <= NEWS_RECENT_DAYS;
      return '<li class="td-feed-item">' +
        '<div class="td-feed-meta">' +
          '<button type="button" class="td-stk-chip" data-td-stock="' + esc(f.ticker) + '" data-td-sub="filings">' + esc(f.stockName) + "</button>" +
          '<span class="td-form-badge">' + esc(f.form) + " · " + esc(f.formZh) + "</span>" +
          (isNew ? '<span class="td-pill-now">近48h</span>' : "") +
          '<span class="muted small">提交于 ' + esc(f.filed) + "</span>" +
        "</div>" +
        '<div class="td-sec-line">' +
          '<a class="td-feed-title" href="' + esc(safeUrl(f.url)) + '" target="_blank" rel="noopener noreferrer">' +
            esc(f.itemNotes || (f.reportDate ? "报告期截止 " + f.reportDate : "打开 SEC 官方申报原件")) +
          " ↗</a>" +
        "</div>" +
      "</li>";
    }).join("") + "</ul>";
    return '<section class="card td-section">' + h + "</section>";
  }

  function renderHtml() {
    var todayStr = bjToday();
    var evData = collectEvents(todayStr);
    var movers = collectMovers();
    var newsData = collectNews(todayStr);
    var secData = collectSecFilings(todayStr);
    var staleTxt = SD.staleSummary ? SD.staleSummary() : "";

    var hero = '<div class="section-head td-head">' +
      '<div>' +
        '<h2 class="stock-title">今日关注 <span class="n">' + esc(bjHeaderDate(todayStr)) + "</span></h2>" +
        '<div class="td-kpi-bar">' +
          '<span class="td-kpi' + (evData.today.length ? " is-hot" : "") + '">今日日程 <b>' + evData.today.length + "</b></span>" +
          '<span class="td-kpi">近7日日程 <b>' + evData.week.length + "</b></span>" +
          '<span class="td-kpi' + (movers.alerts.length ? " is-hot" : "") + '">行情异动 <b>' + movers.alerts.length + "</b></span>" +
          '<span class="td-kpi">近48h资讯 <b>' + newsData.recentCount + "</b></span>" +
        "</div>" +
      "</div>" +
      '<div class="toolbar spacer">' +
        '<button type="button" class="btn" data-td-tab="overview">总览持仓</button>' +
        '<button type="button" class="btn" data-td-tab="calendar">事件日历</button>' +
      "</div>" +
    "</div>";

    var staleBanner = staleTxt
      ? '<div class="stale-banner">缓存提示：' + esc(staleTxt) + '。可点击顶栏「刷新数据」重新同步最新数据。</div>'
      : "";

    return '<div class="td-wrap">' +
      hero +
      staleBanner +
      renderScheduleSection(evData, todayStr) +
      renderMoversSection(movers) +
      '<div class="td-two-col">' +
        renderNewsCard(newsData) +
        renderSecCard(secData) +
      "</div>" +
    "</div>";
  }

  function redrawIfActive() {
    if (!isTodayActive() || !hostEl || !hostEl.isConnected) return;
    hostEl.innerHTML = renderHtml();
  }

  function mount(appEl) {
    hostEl = appEl;
    triggerLiveData();
    ensureMacroEvents();
    ensureSecFilings();
    appEl.innerHTML = renderHtml();
  }

  // ---------------------------------------------------------------- 事件交互
  document.addEventListener("click", function (e) {
    if (!isTodayActive()) return;
    var t = e.target && e.target.closest ? e.target.closest("[data-td-event],[data-td-stock],[data-td-tab],[data-td-retry-macro],[data-td-retry-sec]") : null;
    if (!t) return;

    if (t.hasAttribute("data-td-retry-macro")) {
      macroState.loaded = false;
      macroState.loading = false;
      macroState.error = "";
      ensureMacroEvents();
      redrawIfActive();
      return;
    }
    if (t.hasAttribute("data-td-retry-sec")) {
      secState.loaded = false;
      secState.loading = false;
      secState.error = "";
      ensureSecFilings();
      redrawIfActive();
      return;
    }
    if (t.hasAttribute("data-td-tab")) {
      var tb = t.getAttribute("data-td-tab");
      if (tb && SD.setTab) {
        SD.setTab(tb);
        window.scrollTo({ top: 0, behavior: "auto" });
      }
      return;
    }
    if (t.hasAttribute("data-td-event")) {
      var id = t.getAttribute("data-td-event");
      if (window.StockMacroCalendar && typeof window.StockMacroCalendar.openModal === "function") {
        window.StockMacroCalendar.openModal(id);
      } else if (SD.setTab) {
        SD.setTab("calendar");
      }
      return;
    }
    if (t.hasAttribute("data-td-stock")) {
      var tk = t.getAttribute("data-td-stock");
      var sub = t.getAttribute("data-td-sub") || "market";
      if (!tk) return;
      if (SD.findStock && SD.findStock(tk)) {
        if (SD.openStock) SD.openStock(tk, sub);
      } else if (window.StockDashHooks && window.StockDashHooks.openPreview) {
        SD.state.stockSub = sub;
        window.StockDashHooks.openPreview(tk, tk);
      }
      window.scrollTo({ top: 0, behavior: "auto" });
    }
  });

  document.addEventListener("keydown", function (e) {
    if (!isTodayActive()) return;
    if (e.key !== "Enter" && e.key !== " ") return;
    var row = e.target && e.target.closest ? e.target.closest(".td-ev-row[role='button']") : null;
    if (row) {
      e.preventDefault();
      row.click();
    }
  });

  // 宏观局部刷新后同步失效今日日程缓存，避免切回今日关注仍看到旧值
  document.addEventListener("stockdash:macroreloaded", function () {
    macroState.loaded = false;
    macroState.loading = false;
    macroState.error = "";
    if (isTodayActive()) {
      ensureMacroEvents();
      redrawIfActive();
    }
  });

  window.StockDashHooks = window.StockDashHooks || {};
  window.StockDashHooks.renderToday = mount;
  window.StockToday = {
    mount: mount,
    refresh: function () {
      macroState.loaded = false;
      secState.loaded = false;
      ensureMacroEvents();
      ensureSecFilings();
      redrawIfActive();
    }
  };
})();
