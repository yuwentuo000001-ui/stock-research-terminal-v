/* 今日关注（默认首屏）：聚合当天与近期最需要关注的宏观公布、自选财报日程、行情异动、持仓当日盈亏、近 48 小时新闻与 SEC 公告。
 * 支持：自定义异动阈值与日程预警天数、板块显隐与置顶排序、异动/自选股快捷筛选、手动刷新实时价、资讯/SEC 已读标记（均持久化到 localStorage）。 */
(function () {
  "use strict";

  var SD = window.StockDash;
  if (!SD) return;
  var esc = SD.esc;
  var isNum = SD.isNum;

  var LS_PREFS = "stockdash.today.prefs.v1";
  var LS_READ = "stockdash.today.read.v1";

  var NEAR_52W_RATIO = 0.05;    // 距 52 周高/低点 <= 5% 触发逼近标记
  var NEWS_RECENT_DAYS = 2;     // 近 48 小时新闻窗口（2 个自然日内）
  var SEC_RECENT_DAYS = 14;     // SEC 近期重要公告窗口（14 天内）
  var READ_TTL_MS = 30 * 86400000;
  var READ_MAX_ITEMS = 300;

  var ALL_SECTIONS = ["schedule", "movers", "news", "sec"];
  var SECTION_LABELS = {
    schedule: "重点日程（宏观与财报）",
    movers: "自选与持仓今日异动",
    news: "最新重要资讯",
    sec: "SEC 近期重要公告"
  };
  var MOVE_PRESETS = [1, 2, 3, 5];
  var DAY_PRESETS = [3, 7, 14, 30];

  var FORM_ZH = {
    "10-K": "年报", "10-K/A": "年报修订", "10-KT": "过渡年报",
    "10-Q": "季报", "10-Q/A": "季报修订", "10-QT": "过渡季报",
    "8-K": "重大公告", "8-K/A": "重大公告修订",
    "20-F": "外国年报", "20-F/A": "外国年报修订",
    "6-K": "外国公告", "6-K/A": "外国公告修订",
    "40-F": "加拿大年报", "40-F/A": "加拿大年报修订",
    "4": "内部人交易", "4/A": "内部人交易修订",
    "3": "内部人初始持股", "3/A": "内部人初始持股修订",
    "5": "内部人年度持股", "5/A": "内部人年度持股修订",
    "SC 13D": "5%+积极举牌", "SC 13D/A": "举牌持股变动",
    "SC 13G": "5%+机构持股", "SC 13G/A": "机构持股变动",
    "SCHEDULE 13D": "5%+积极举牌", "SCHEDULE 13D/A": "举牌持股变动",
    "SCHEDULE 13G": "5%+机构持股", "SCHEDULE 13G/A": "机构持股变动"
  };
  var ITEM_ZH = {
    "1.01": "重大协议", "2.01": "资产收购/处置", "2.02": "业绩公告",
    "2.03": "新增债务", "2.05": "重组费用", "2.06": "资产减值",
    "4.02": "财报重述", "5.01": "控制权变更", "5.02": "高管/董事变动",
    "5.07": "股东投票", "7.01": "公平披露(FD)", "8.01": "其他重大事件"
  };
  var TYPE_META = {
    FOMC: { label: "美联储 FOMC", cls: "mc-t-fomc", macroSub: "fomc" },
    NFP: { label: "美国非农", cls: "mc-t-nfp", macroSub: "nfp" },
    CPI: { label: "美国 CPI", cls: "mc-t-cpi", macroSub: "cpi" },
    PCE: { label: "美国 PCE", cls: "mc-t-pce", macroSub: "pce" },
    EARNINGS: { label: "预计财报", cls: "mc-t-earn", macroSub: "" }
  };

  function defaultPrefs() {
    return {
      movePct: 3,
      days: 7,
      order: ALL_SECTIONS.slice(),
      hidden: {},
      moversFilter: "all",   // all | held | alert
      feedTicker: "ALL",     // ALL 或 ticker
      secScope: "all",       // all | filings | insider | ownership
      hideRead: false,
      pulseCollapsed: false
    };
  }

  function sanitizePrefs(raw) {
    var d = defaultPrefs();
    if (!raw || typeof raw !== "object") return d;
    var mp = Number(raw.movePct);
    if (isFinite(mp) && mp >= 0.5 && mp <= 20) d.movePct = Math.round(mp * 10) / 10;
    var dy = Number(raw.days);
    if (isFinite(dy) && dy >= 1 && dy <= 90) d.days = Math.round(dy);
    if (Array.isArray(raw.order)) {
      var ord = raw.order.filter(function (k) { return ALL_SECTIONS.indexOf(k) >= 0; });
      ALL_SECTIONS.forEach(function (k) { if (ord.indexOf(k) < 0) ord.push(k); });
      d.order = ord;
    }
    if (raw.hidden && typeof raw.hidden === "object") {
      ALL_SECTIONS.forEach(function (k) { if (raw.hidden[k]) d.hidden[k] = true; });
    }
    if (raw.moversFilter === "all" || raw.moversFilter === "held" || raw.moversFilter === "alert") {
      d.moversFilter = raw.moversFilter;
    }
    if (typeof raw.feedTicker === "string" && raw.feedTicker.trim()) {
      d.feedTicker = raw.feedTicker.trim();
    }
    if (raw.secScope === "all" || raw.secScope === "filings" || raw.secScope === "insider" || raw.secScope === "ownership") {
      d.secScope = raw.secScope;
    }
    d.hideRead = !!raw.hideRead;
    d.pulseCollapsed = !!raw.pulseCollapsed;
    return d;
  }

  var prefs = defaultPrefs();
  var readMap = {};          // key -> timestamp
  var settingsOpen = false;
  var saveWarn = "";
  var clearReadArmed = false;
  var clearReadTimer = null;

  function loadPrefs() {
    try {
      var raw = localStorage.getItem(LS_PREFS);
      prefs = raw ? sanitizePrefs(JSON.parse(raw)) : defaultPrefs();
    } catch (e) {
      prefs = defaultPrefs();
    }
  }
  function savePrefs() {
    try {
      localStorage.setItem(LS_PREFS, JSON.stringify(prefs));
      saveWarn = "";
      return true;
    } catch (e) {
      saveWarn = "本地存储不可用，偏好设置仅在本次会话生效。";
      return false;
    }
  }

  function loadReadMap() {
    readMap = {};
    try {
      var raw = JSON.parse(localStorage.getItem(LS_READ) || "null");
      if (raw && typeof raw === "object") {
        var cutoff = Date.now() - READ_TTL_MS;
        Object.keys(raw).forEach(function (k) {
          var ts = Number(raw[k]);
          if (isFinite(ts) && ts >= cutoff) readMap[k] = ts;
        });
      }
    } catch (e) {
      readMap = {};
    }
  }
  function saveReadMap() {
    try {
      var keys = Object.keys(readMap);
      if (keys.length > READ_MAX_ITEMS) {
        keys.sort(function (a, b) { return (readMap[b] || 0) - (readMap[a] || 0); });
        var pruned = {};
        keys.slice(0, READ_MAX_ITEMS).forEach(function (k) { pruned[k] = readMap[k]; });
        readMap = pruned;
      }
      localStorage.setItem(LS_READ, JSON.stringify(readMap));
      return true;
    } catch (e) {
      return false;
    }
  }
  function isRead(key) { return !!(key && readMap[key]); }
  function markRead(key, val) {
    if (!key) return;
    if (val) readMap[key] = Date.now();
    else delete readMap[key];
    saveReadMap();
  }
  function clearReadMap() {
    readMap = {};
    saveReadMap();
  }

  loadPrefs();
  loadReadMap();

  var macroState = { loaded: false, loading: false, events: [], error: "" };
  var secState = { loaded: false, loading: false, data: null, error: "" };
  var hostEl = null;

  // ---------------------------------------------------------------- 全球市场风向标条（Market Pulse）
  var PULSE_TTL_MS = 30000;
  var PULSE_TIMEOUT_MS = 9000;
  var PULSE_ITEMS = [
    { id: ".SPX",     name: "标普 500",   shortName: "标普",   src: "cnbc",    dec: 2, summary: true },
    { id: ".NDX",     name: "纳指 100",   shortName: "纳100",  src: "cnbc",    dec: 2, summary: true },
    { id: ".SOX",     name: "费城半导体", shortName: "费半",   src: "cnbc",    dec: 2 },
    { id: "hkHSI",    name: "恒生指数",   shortName: "恒指",   src: "tencent", dec: 2, delayed: true, summary: true },
    { id: "hkHSTECH", name: "恒生科技",   shortName: "恒科",   src: "tencent", dec: 2, delayed: true },
    { id: "sh000300", name: "沪深 300",   shortName: "沪深300", src: "tencent", dec: 2, delayed: false, summary: true },
    { id: "US10Y",    name: "美债 10Y",   shortName: "10Y",    src: "cnbc",    dec: 2, kind: "yield", summary: true },
    { id: ".VIX",     name: "VIX 恐慌",   shortName: "VIX",    src: "cnbc",    dec: 2, kind: "vix", summary: true },
    { id: ".DXY",     name: "美元指数",   shortName: "美元",   src: "cnbc",    dec: 2 },
    { id: "CNH=",     name: "离岸人民币", shortName: "CNH",    src: "cnbc",    dec: 4 }
  ];
  var PULSE_CNBC_SYMS = PULSE_ITEMS.filter(function (x) { return x.src === "cnbc"; }).map(function (x) { return x.id; });
  var PULSE_TENCENT_KEYS = PULSE_ITEMS.filter(function (x) { return x.src === "tencent"; }).map(function (x) { return x.id; });
  var pulseState = { items: {}, loading: false, at: 0, error: "" };
  var pulseReqSeq = 0;

  function parsePulseNum(v) {
    if (v === null || v === undefined) return null;
    var s = String(v).trim();
    if (!s || s === "--" || s === "N/A") return null;
    if (/^unch$/i.test(s)) return 0;
    s = s.replace(/[,%\s]/g, "");
    var n = Number(s);
    return isFinite(n) ? n : null;
  }

  function parsePulseCnbc(json) {
    var out = {};
    var root = json && json.FormattedQuoteResult ? json.FormattedQuoteResult.FormattedQuote : null;
    var list = Array.isArray(root) ? root : (root && typeof root === "object" ? [root] : []);
    list.forEach(function (item) {
      if (!item || !item.symbol) return;
      var sym = String(item.symbol).trim().toUpperCase();
      if (!sym || String(item.code) === "1") return;
      var price = parsePulseNum(item.last);
      if (!isNum(price)) return;
      var prevClose = parsePulseNum(item.previous_day_closing);
      var change = parsePulseNum(item.change);
      var pct = parsePulseNum(item.change_pct);
      if (!isNum(change) && isNum(prevClose)) change = price - prevClose;
      if (!isNum(pct) && isNum(prevClose) && prevClose > 0 && isNum(change)) pct = (change / prevClose) * 100;
      var mktStatus = String(item.curmktstatus || "").trim().toUpperCase();
      out[sym] = {
        price: price,
        prevClose: prevClose,
        change: isNum(change) ? change : 0,
        pct: isNum(pct) ? pct : 0,
        time: String(item.last_timedate || "").trim(),
        mktStatus: mktStatus,
        realTime: String(item.realTime || "").toLowerCase() === "true",
        source: "cnbc"
      };
    });
    return out;
  }

  function parsePulseTencent(text) {
    var out = {};
    String(text || "").split(";").forEach(function (line) {
      var m = /v_([^=]+)="([^"]*)"/.exec(line);
      if (!m) return;
      var key = m[1].trim();
      var f = m[2].split("~");
      if (f.length < 33 || !f[3]) return;
      var price = parsePulseNum(f[3]);
      if (!isNum(price) || price <= 0) return;
      var prevClose = parsePulseNum(f[4]);
      var change = parsePulseNum(f[31]);
      var pct = parsePulseNum(f[32]);
      if (!isNum(change) && isNum(prevClose) && prevClose > 0) change = price - prevClose;
      if (!isNum(pct) && isNum(prevClose) && prevClose > 0 && isNum(change)) pct = (change / prevClose) * 100;
      var rawT = String(f[30] || "").trim();
      var timeStr = rawT;
      if (/^\d{14}$/.test(rawT)) {
        timeStr = rawT.slice(4, 6) + "-" + rawT.slice(6, 8) + " " + rawT.slice(8, 10) + ":" + rawT.slice(10, 12);
      }
      out[key] = {
        price: price,
        prevClose: prevClose,
        change: isNum(change) ? change : 0,
        pct: isNum(pct) ? pct : 0,
        time: timeStr,
        mktStatus: "",
        realTime: key.indexOf("sh") === 0 || key.indexOf("sz") === 0 || key.indexOf("bj") === 0,
        source: "tencent"
      };
    });
    return out;
  }

  function pulseFetchWithTimeout(url, parseFn) {
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = null;
    var timeout = new Promise(function (_, rej) {
      timer = setTimeout(function () { if (ctrl) ctrl.abort(); rej(new Error("超时")); }, PULSE_TIMEOUT_MS);
    });
    var opts = ctrl ? { signal: ctrl.signal, cache: "no-store" } : { cache: "no-store" };
    var req = fetch(url, opts).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return parseFn(r);
    });
    return Promise.race([req, timeout]).then(
      function (v) { clearTimeout(timer); return v; },
      function (e) { clearTimeout(timer); throw e; }
    );
  }

  function ensureMarketPulse(force) {
    var now = Date.now();
    if (!force && pulseState.loading) return;
    if (!force && pulseState.at && now - pulseState.at < PULSE_TTL_MS && Object.keys(pulseState.items).length) return;
    var seq = ++pulseReqSeq;
    pulseState.loading = true;
    pulseState.error = "";
    if (force) redrawIfActive();

    var cnbcUrl = "https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=" +
      encodeURIComponent(PULSE_CNBC_SYMS.join("|")) +
      "&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json&events=1";
    var tencentUrl = "https://qt.gtimg.cn/q=" + PULSE_TENCENT_KEYS.join(",");

    var pCnbc = pulseFetchWithTimeout(cnbcUrl, function (r) { return r.json(); })
      .then(function (j) { return { ok: true, map: parsePulseCnbc(j) }; })
      .catch(function (e) { return { ok: false, map: {}, err: e }; });

    var pTencent = pulseFetchWithTimeout(tencentUrl, function (r) { return r.arrayBuffer(); })
      .then(function (buf) {
        var text = typeof TextDecoder !== "undefined" ? new TextDecoder("gbk").decode(buf) : "";
        return { ok: true, map: parsePulseTencent(text) };
      })
      .catch(function (e) { return { ok: false, map: {}, err: e }; });

    Promise.all([pCnbc, pTencent]).then(function (results) {
      if (seq !== pulseReqSeq) return;
      var next = Object.assign({}, pulseState.items);
      var anyOk = false;
      var failedSrcs = [];
      results.forEach(function (res, idx) {
        if (res.ok && res.map && Object.keys(res.map).length) {
          anyOk = true;
          Object.keys(res.map).forEach(function (k) { next[k] = res.map[k]; });
        } else {
          failedSrcs.push(idx === 0 ? "美股/宏源" : "港A指数");
        }
      });
      pulseState.loading = false;
      if (anyOk) {
        pulseState.items = next;
        pulseState.at = Date.now();
        pulseState.error = failedSrcs.length ? ("部分源暂不可用：" + failedSrcs.join("、")) : "";
      } else {
        pulseState.error = "市场风向标加载失败，请稍后重试";
      }
      redrawIfActive();
    });
  }

  function fmtPulseVal(item, q) {
    if (!q || !isNum(q.price)) return "—";
    if (item.kind === "yield") return q.price.toFixed(2) + "%";
    if (item.dec === 4) return q.price.toFixed(4);
    return q.price >= 1000
      ? q.price.toLocaleString("en-US", { minimumFractionDigits: item.dec, maximumFractionDigits: item.dec })
      : q.price.toFixed(item.dec);
  }

  function fmtPulseDelta(item, q) {
    if (!q) return { text: "—", cls: "" };
    if (item.kind === "yield") {
      if (!isNum(q.change)) return { text: "—", cls: "" };
      var bp = q.change * 100;
      if (Math.abs(bp) < 0.05) return { text: "0.0bp", cls: "" };
      return {
        text: (bp > 0 ? "+" : "−") + Math.abs(bp).toFixed(1) + "bp",
        cls: bp > 0 ? "up" : "down"
      };
    }
    if (!isNum(q.pct)) return { text: "—", cls: "" };
    if (Math.abs(q.pct) < 0.005) return { text: "0.00%", cls: "" };
    return {
      text: (q.pct > 0 ? "+" : "−") + Math.abs(q.pct).toFixed(2) + "%",
      cls: q.pct > 0 ? "up" : "down"
    };
  }

  function pulseBadgeMeta(item, q) {
    if (!q) return { text: "", cls: "" };
    if (item.src === "tencent") {
      return item.delayed ? { text: "延15分", cls: "is-delay" } : { text: "实时", cls: "is-live" };
    }
    if (q.mktStatus === "CLOSED") return { text: "休市", cls: "is-closed" };
    return q.realTime ? { text: "实时", cls: "is-live" } : { text: "延迟", cls: "is-delay" };
  }

  function renderMarketPulse() {
    var hasAny = Object.keys(pulseState.items).length > 0;
    var collapsed = !!prefs.pulseCollapsed;
    var clock = pulseState.at ? fmtBjClock(pulseState.at) : "";
    var metaTxt = pulseState.loading && !hasAny
      ? "正在拉取全球核心指数与债汇…"
      : (clock ? ("更新 " + clock + " · CNBC实时 / 港股延15分") : "全球核心股指 · 利率 · 波动 · 汇率");
    if (pulseState.error) metaTxt += " · " + pulseState.error;

    var head = '<div class="td-pulse-head">' +
      '<div class="td-pulse-title-grp">' +
        '<span class="td-pulse-title">市场风向标</span>' +
        '<span class="td-pulse-meta muted">' + esc(metaTxt) + "</span>" +
      "</div>" +
      '<div class="td-pulse-acts">' +
        '<button type="button" class="btn td-mini-btn" data-td-refresh-pulse="1"' + (pulseState.loading ? " disabled" : "") + ">" + (pulseState.loading ? "刷新中…" : "刷新") + "</button>" +
        '<button type="button" class="btn td-mini-btn" data-td-toggle-pulse="1" aria-expanded="' + (!collapsed) + '">' + (collapsed ? "展开" : "收起") + "</button>" +
      "</div>" +
    "</div>";

    var body = "";
    if (collapsed) {
      var sumItems = PULSE_ITEMS.filter(function (it) { return it.summary; });
      body = '<div class="td-pulse-mini">' + sumItems.map(function (it) {
        var q = pulseState.items[it.id];
        var d = fmtPulseDelta(it, q);
        return '<span class="td-pulse-chip">' +
          '<span class="td-pulse-chip-name">' + esc(it.shortName) + "</span>" +
          '<b class="td-pulse-chip-val">' + esc(fmtPulseVal(it, q)) + "</b>" +
          '<span class="td-pulse-chip-chg ' + d.cls + '">' + esc(d.text) + "</span>" +
        "</span>";
      }).join("") + "</div>";
    } else {
      body = '<div class="td-pulse-grid" role="list" aria-label="全球市场风向标">' + PULSE_ITEMS.map(function (it) {
        var q = pulseState.items[it.id];
        var d = fmtPulseDelta(it, q);
        var b = pulseBadgeMeta(it, q);
        var tip = it.name + " (" + it.id + ")" + (q && q.time ? " · " + q.time : "");
        return '<div class="td-pulse-card' + (d.cls ? " is-" + d.cls : "") + '" role="listitem" title="' + esc(tip) + '">' +
          '<div class="td-pulse-top">' +
            '<span class="td-pulse-name">' + esc(it.name) + "</span>" +
            (b.text ? '<span class="td-pulse-tag ' + b.cls + '">' + esc(b.text) + "</span>" : "") +
          "</div>" +
          '<div class="td-pulse-val">' + esc(fmtPulseVal(it, q)) + "</div>" +
          '<div class="td-pulse-chg ' + d.cls + '">' + esc(d.text) + "</div>" +
        "</div>";
      }).join("") + "</div>";
    }

    return '<section class="card td-pulse' + (collapsed ? " is-collapsed" : "") + '" aria-label="全球市场风向标">' + head + body + "</section>";
  }

  function safeUrl(u) {
    if (SD.safeUrl) return SD.safeUrl(u);
    return /^https?:\/\//i.test(String(u || "")) ? String(u) : "#";
  }

  function isTodayActive() {
    return !!(SD && SD.state && SD.state.tab === "today");
  }

  // ---------------------------------------------------------------- 日期与时区工具（统一北京时间 UTC+8）
  function bjToday() {
    if (SD.bjToday) return SD.bjToday();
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

  function fmtBjClock(ts) {
    if (!ts) return "";
    try {
      return new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
      }).format(new Date(ts));
    } catch (e) {
      return "";
    }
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

  function fmtSecUrl(cik, acc, doc, form) {
    var cikNum = String(parseInt(cik, 10) || "");
    var accClean = String(acc || "").replace(/-/g, "");
    if (!cikNum || !accClean) return "https://www.sec.gov/edgar/searchedgar/companysearch";
    var file = String(doc || "");
    var fm = String(form || "").toUpperCase();
    if (SEC_INSIDER_FORMS[fm] && /^xsl[^/]+\/[^/]+$/i.test(file)) {
      return "https://www.sec.gov/Archives/edgar/data/" + encodeURIComponent(cikNum) + "/" + encodeURIComponent(accClean) + "/" + file.split("/").map(encodeURIComponent).join("/");
    }
    if (file.indexOf("/") >= 0) file = file.split("/").pop();
    return "https://www.sec.gov/Archives/edgar/data/" + encodeURIComponent(cikNum) + "/" + encodeURIComponent(accClean) + "/" + encodeURIComponent(file);
  }

  // ---------------------------------------------------------------- 数据加载（复用已有共享缓存）
  function ensureMacroEvents(force) {
    if ((!force && macroState.loaded) || macroState.loading) return;
    if (!window.StockMacroCalendar || typeof window.StockMacroCalendar.loadAll !== "function") return;
    macroState.loading = true;
    macroState.error = "";
    var loader = (force && typeof window.StockMacroCalendar.reload === "function")
      ? window.StockMacroCalendar.reload()
      : window.StockMacroCalendar.loadAll();
    loader.then(function (cache) {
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

  var SEC_SUB_TTL = 5 * 60 * 1000;
  var SEC_LIVE_TIMEOUT = 10000;
  var SEC_KEY_FORMS = { "10-K": 1, "10-K/A": 1, "10-KT": 1, "10-Q": 1, "10-Q/A": 1, "10-QT": 1, "8-K": 1, "8-K/A": 1, "20-F": 1, "20-F/A": 1, "6-K": 1, "6-K/A": 1, "40-F": 1, "40-F/A": 1 };
  var SEC_INSIDER_FORMS = { "4": 1, "4/A": 1, "3": 1, "3/A": 1, "5": 1, "5/A": 1 };
  var SEC_INST_FORMS = {
    "SC 13D": 1, "SC 13D/A": 1, "SC 13G": 1, "SC 13G/A": 1,
    "SCHEDULE 13D": 1, "SCHEDULE 13D/A": 1, "SCHEDULE 13G": 1, "SCHEDULE 13G/A": 1
  };

  function readSecSubCache(cik) {
    try {
      var raw = sessionStorage.getItem("sec.sub." + cik);
      if (!raw) return null;
      var o = JSON.parse(raw);
      if (!o || !Array.isArray(o.rows) || !Array.isArray(o.own) || Date.now() - (o.at || 0) > SEC_SUB_TTL) return null;
      return o;
    } catch (e) { return null; }
  }
  function writeSecSubCache(cik, o) {
    try { sessionStorage.setItem("sec.sub." + cik, JSON.stringify(o)); } catch (e) {}
  }
  function compactSecSub(d) {
    var r = (d && d.filings && d.filings.recent) || {};
    var rows = [];
    var own = [];
    var insiderCnt = 0;
    var instCnt = 0;
    var n = (r.form || []).length;
    for (var i = 0; i < n && (rows.length < 60 || insiderCnt < 60 || instCnt < 30); i++) {
      var fm = r.form[i];
      if (SEC_KEY_FORMS[fm]) {
        if (rows.length < 60) {
          rows.push([fm, r.filingDate[i], (r.reportDate && r.reportDate[i]) || "", r.accessionNumber[i], (r.primaryDocument && r.primaryDocument[i]) || "",
            (r.items && r.items[i]) || "", (r.primaryDocDescription && r.primaryDocDescription[i]) || ""]);
        }
      } else if (SEC_INSIDER_FORMS[fm]) {
        if (insiderCnt < 60) {
          insiderCnt++;
          own.push([fm, r.filingDate[i], (r.reportDate && r.reportDate[i]) || "", r.accessionNumber[i], (r.primaryDocument && r.primaryDocument[i]) || "",
            (r.items && r.items[i]) || "", (r.primaryDocDescription && r.primaryDocDescription[i]) || ""]);
        }
      } else if (SEC_INST_FORMS[fm]) {
        if (instCnt < 30) {
          instCnt++;
          own.push([fm, r.filingDate[i], (r.reportDate && r.reportDate[i]) || "", r.accessionNumber[i], (r.primaryDocument && r.primaryDocument[i]) || "",
            (r.items && r.items[i]) || "", (r.primaryDocDescription && r.primaryDocDescription[i]) || ""]);
        }
      }
    }
    return { name: (d && d.name) || "", rows: rows, own: own, at: Date.now() };
  }
  function fetchLiveSecSub(cik, force) {
    if (!force) {
      var cached = readSecSubCache(cik);
      if (cached) return Promise.resolve({ ok: true, data: cached });
    }
    var ctrl = typeof AbortController === "function" ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, SEC_LIVE_TIMEOUT) : null;
    var opts = { cache: force ? "reload" : "default" };
    if (ctrl) opts.signal = ctrl.signal;
    return fetch("https://data.sec.gov/submissions/CIK" + cik + ".json", opts).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }).then(function (d) {
      if (timer) clearTimeout(timer);
      var c = compactSecSub(d);
      writeSecSubCache(cik, c);
      return { ok: true, data: c };
    }).catch(function () {
      if (timer) clearTimeout(timer);
      return { ok: false, data: null };
    });
  }

  var secReqSeq = 0;
  var customSecCiks = {};
  function resolveWatchlistCiks() {
    var activeRows = (SD.state.stocks || []).filter(function (s) { return !s.preview; });
    var known = [];
    var needResolve = [];
    activeRows.forEach(function (s) {
      var cik = (s.secFilings && s.secFilings.cik) ? String(s.secFilings.cik) : (customSecCiks[s.ticker] || "");
      if (cik) {
        if (known.indexOf(cik) < 0) known.push(cik);
      } else if (s.dynamic && (!s.market || s.market === "US") && !/\.(HK|SS|SZ|BJ|KS|KQ|T|TW|L)$/i.test(s.ticker || "") && typeof window.loadSecXbrlForTicker === "function") {
        needResolve.push(s.ticker);
      }
    });
    if (!needResolve.length) return Promise.resolve(known);
    return Promise.all(needResolve.map(function (tk) {
      return window.loadSecXbrlForTicker(tk).then(function (info) {
        if (info && info.cik) {
          var c = String(info.cik);
          customSecCiks[tk] = c;
          return c;
        }
        return null;
      }).catch(function () { return null; });
    })).then(function (resolved) {
      resolved.forEach(function (c) { if (c && known.indexOf(c) < 0) known.push(c); });
      return known;
    });
  }

  function ensureSecFilings(force) {
    if (!force && (secState.loaded || secState.loading)) return;
    var mySeq = ++secReqSeq;
    secState.loading = true;
    secState.error = "";
    var req = SD.fetchJson ? SD.fetchJson("data/sec_filings.json", { force: !!force }) : fetch("data/sec_filings.json", { cache: force ? "reload" : "no-cache" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
    req.then(function (d) {
      return { ok: true, snap: d && typeof d === "object" ? d : { ciks: {} }, err: null };
    }, function (err) {
      return { ok: false, snap: { ciks: {} }, err: err };
    }).then(function (snapRes) {
      if (mySeq !== secReqSeq) return;
      var snap = snapRes.snap;
      if (snapRes.ok) {
        secState.data = { updatedAt: snap.updatedAt || "", ciks: Object.assign({}, snap.ciks || {}) };
        secState.snapUpdatedAt = snap.updatedAt || "";
        secState.liveCount = 0;
        secState.totalCiks = 0;
        secState.liveAt = 0;
        secState.loaded = true;
        secState.loading = false;
        redrawIfActive();
      }
      // [FIX-B4] 并发直连 SEC EDGAR submissions（支持 CORS，与 sec.js 共享 5 分钟 sessionStorage 缓存），快照失败时也尝试直连
      resolveWatchlistCiks().then(function (ciks) {
        if (mySeq !== secReqSeq) return;
        if (!ciks.length) {
          if (!snapRes.ok) {
            secState.loading = false;
            secState.error = (snapRes.err && snapRes.err.message) || "加载 SEC 公告快照失败";
            redrawIfActive();
          }
          return;
        }
        secState.totalCiks = ciks.length;
        return Promise.all(ciks.map(function (cik) {
          return fetchLiveSecSub(cik, !!force).then(function (res) { return { cik: cik, res: res }; });
        })).then(function (results) {
          if (mySeq !== secReqSeq) return;
          var liveOk = 0, maxAt = 0;
          var nextCiks = Object.assign({}, snap.ciks || {});
          results.forEach(function (it) {
            if (it.res && it.res.ok && it.res.data && Array.isArray(it.res.data.rows)) {
              nextCiks[it.cik] = {
                n: it.res.data.name || "",
                f: it.res.data.rows,
                own: Array.isArray(it.res.data.own) ? it.res.data.own : []
              };
              liveOk++;
              if (it.res.data.at > maxAt) maxAt = it.res.data.at;
            }
          });
          if (!snapRes.ok && liveOk === 0) {
            secState.loading = false;
            secState.error = (snapRes.err && snapRes.err.message) || "加载 SEC 公告失败";
            redrawIfActive();
            return;
          }
          secState.data = { updatedAt: snap.updatedAt || "", ciks: nextCiks };
          secState.liveCount = liveOk;
          secState.liveAt = maxAt || (liveOk ? Date.now() : 0);
          secState.loaded = true;
          secState.loading = false;
          secState.error = "";
          redrawIfActive();
        });
      });
    });
  }

  function allWatchAndHeldTickers() {
    var activeRows = (SD.state.stocks || []).filter(function (s) { return !s.preview; });
    var heldTickers = window.StockPortfolio && window.StockPortfolio.getAll ? Object.keys(window.StockPortfolio.getAll()) : [];
    return activeRows.map(function (x) { return x.ticker; }).concat(heldTickers);
  }

  function triggerLiveData(force) {
    var activeRows = (SD.state.stocks || []).filter(function (s) { return !s.preview; });
    var dynRows = activeRows.filter(function (s) { return s.dynamic; });
    if (dynRows.length && window.StockDashHooks && window.StockDashHooks.ensureOverviewData) {
      window.StockDashHooks.ensureOverviewData(dynRows);
    }
    if (window.StockPortfolio && window.StockPortfolio.heldNeedingQuotes && window.StockDashHooks && window.StockDashHooks.ensureHeldQuotes) {
      window.StockDashHooks.ensureHeldQuotes(window.StockPortfolio.heldNeedingQuotes());
    }
    var tickers = allWatchAndHeldTickers();
    if (window.StockLiveQuotes) {
      if (force && typeof window.StockLiveQuotes.refresh === "function") {
        window.StockLiveQuotes.refresh(tickers);
      } else {
        window.StockLiveQuotes.ensure(tickers);
      }
    }
    ensureMarketPulse(!!force);
  }

  // ---------------------------------------------------------------- 数据聚合计算
  function collectEvents(todayStr) {
    var list = macroState.events || [];
    var winDays = prefs.days;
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
      } else if (dd > 0 && dd <= winDays) {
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
      var ta = a.beijingTime || "99:99", tb = b.beijingTime || "99:99";
      if (ta !== tb) return ta < tb ? -1 : 1;
      var ia = String(a.id || ""), ib = String(b.id || "");
      return ia < ib ? -1 : ia > ib ? 1 : 0;
    }
    todayEvs.sort(sortByTime);
    weekEvs.sort(sortByTime);
    return { today: todayEvs, week: weekEvs, nextMacro: nextMacro, nextEarn: nextEarn };
  }

  function collectMovers() {
    var activeRows = (SD.state.stocks || []).filter(function (s) { return !s.preview; });
    var holdingsMap = window.StockPortfolio && window.StockPortfolio.getAll ? window.StockPortfolio.getAll() : {};
    var threshold = prefs.movePct;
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
        if (m.dayPct >= threshold) {
          tags.push({ text: "大涨 ≥" + threshold + "%", cls: "td-tag-up" });
          score += 50;
        } else if (m.dayPct <= -threshold) {
          tags.push({ text: "大跌 ≤-" + threshold + "%", cls: "td-tag-down" });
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
      if (isNum(m.price) && window.StockNotes && typeof window.StockNotes.evaluateAlert === "function") {
        var noteAlert = window.StockNotes.evaluateAlert(tk, m.price, m.currency || s.currency);
        if (noteAlert && noteAlert.hitStop) {
          tags.unshift({ text: "触及止损位", cls: "td-tag-down" });
          score += 80;
        } else if (noteAlert && noteAlert.hitTarget) {
          tags.unshift({ text: "已达目标价", cls: "td-tag-up" });
          score += 70;
        }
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

    var baseMap = SD.baseStockMap ? SD.baseStockMap() : {};
    Object.keys(holdingsMap).forEach(function (tk) {
      if (seen[tk]) return;
      var baseStock = baseMap[tk];
      if (baseStock) {
        pushItem(baseStock, true);
        return;
      }
      var h = holdingsMap[tk];
      var lq = window.StockLiveQuotes && window.StockLiveQuotes.get ? window.StockLiveQuotes.get(tk) : null;
      var hq = (!lq || !isNum(lq.price)) && window.StockDashHooks && typeof window.StockDashHooks.getHeldQuote === "function"
        ? window.StockDashHooks.getHeldQuote(tk)
        : null;
      var q = (lq && isNum(lq.price)) ? lq : (hq && isNum(hq.price) ? hq : null);
      var fakeStock = { ticker: tk, name: h.name || (q && q.name) || tk, currency: (q && q.currency) || h.currency || "USD", price: q ? q.price : null, dayPct: q ? q.pct : null };
      pushItem(fakeStock, true);
    });

    items.sort(function (a, b) {
      if (a.hasAlert !== b.hasAlert) return a.hasAlert ? -1 : 1;
      if (b.score !== a.score) return b.score - a.score;
      return String(a.ticker).localeCompare(String(b.ticker));
    });

    var alerts = items.filter(function (x) { return x.hasAlert; });
    var held = items.filter(function (x) { return x.isHeld; });
    return { all: items, alerts: alerts, held: held };
  }

  function activeStockChoices() {
    return (SD.state.stocks || []).filter(function (s) { return !s.preview; }).map(function (s) {
      return { ticker: s.ticker, name: s.name || s.ticker };
    });
  }

  function effectiveFeedTicker() {
    if (prefs.feedTicker === "ALL") return "ALL";
    var list = activeStockChoices();
    for (var i = 0; i < list.length; i++) {
      if (list[i].ticker === prefs.feedTicker) return prefs.feedTicker;
    }
    return "ALL";
  }

  function collectNews(todayStr) {
    var activeRows = (SD.state.stocks || []).filter(function (s) { return !s.preview; });
    var filterTk = effectiveFeedTicker();
    var all = [];
    var seenUrl = {};
    var globalRecentCount = 0;
    activeRows.forEach(function (s) {
      (s.news || []).forEach(function (n) {
        if (!n || !n.title) return;
        var rkey = "news:" + s.ticker + ":" + (n.url || n.title);
        if (seenUrl[rkey]) return;
        seenUrl[rkey] = true;
        var dd = diffDays(todayStr, n.date);
        var ageDays = isFinite(dd) ? dd : 999;
        if (ageDays >= -1 && ageDays <= NEWS_RECENT_DAYS) globalRecentCount++;
        if (filterTk !== "ALL" && s.ticker !== filterTk) return;
        all.push({
          key: rkey,
          ticker: s.ticker,
          stockName: s.name || s.ticker,
          date: n.date || "",
          ageDays: ageDays,
          cat: n.cat || "",
          title: n.titleZh || n.title,
          titleOrig: n.title || "",
          hasZh: !!(n.titleZh && n.titleZh !== n.title),
          untranslated: !n.titleZh && /[A-Za-z]{4,}/.test(n.title || "") && !/[\u4e00-\u9fff]/.test(n.title || ""),
          source: n.sourceZh || n.source || "",
          sourceOrig: n.source || "",
          url: n.url || "",
          read: isRead(rkey)
        });
      });
    });
    all.sort(function (a, b) {
      if (a.date !== b.date) return a.date > b.date ? -1 : 1;
      return 0;
    });
    var recent = all.filter(function (x) { return x.ageDays >= -1 && x.ageDays <= NEWS_RECENT_DAYS; });
    var isRecent = recent.length > 0;
    var baseList = isRecent ? recent : all;
    var readCount = baseList.filter(function (x) { return x.read; }).length;
    var visible = prefs.hideRead ? baseList.filter(function (x) { return !x.read; }) : baseList;
    return {
      items: visible.slice(0, isRecent ? 10 : 6),
      isRecent: isRecent,
      recentCount: recent.length,
      globalRecentCount: globalRecentCount,
      readCount: readCount,
      totalInPool: baseList.length
    };
  }

  function secBadgeClass(form) {
    var fm = String(form || "").toUpperCase();
    if (SEC_INSIDER_FORMS[fm]) return "sec-f-form4";
    if (SEC_INST_FORMS[fm]) return fm.indexOf("13D") >= 0 ? "sec-f-13d" : "sec-f-13g";
    return "";
  }

  function collectSecFilings(todayStr) {
    var emptyCounts = { all: 0, filings: 0, insider: 0, ownership: 0 };
    if (!secState.loaded || !secState.data || !secState.data.ciks) {
      return { items: [], recentCount: 0, readCount: 0, fallback: false, counts: emptyCounts };
    }
    var activeRows = (SD.state.stocks || []).filter(function (s) { return !s.preview; });
    var filterTk = effectiveFeedTicker();
    var cikToStocks = {};
    activeRows.forEach(function (s) {
      if (filterTk !== "ALL" && s.ticker !== filterTk) return;
      var cik = (s.secFilings && s.secFilings.cik) ? String(s.secFilings.cik) : (customSecCiks[s.ticker] || "");
      if (cik) {
        if (!cikToStocks[cik]) cikToStocks[cik] = [];
        cikToStocks[cik].push(s);
      }
    });
    var ciksMap = secState.data.ciks;
    var all = [];
    var seenKey = {};
    function pushRow(cik, primary, stockLabel, r, kind) {
      var form = String(r[0] || "").toUpperCase();
      if (!FORM_ZH[form]) return;
      var filed = String(r[1] || "");
      var age = diffDays(todayStr, filed);
      var itemsStr = String(r[5] || "");
      var itemNotes = itemsStr.split(",").map(function (it) {
        it = it.trim();
        return ITEM_ZH[it] ? it + " " + ITEM_ZH[it] : "";
      }).filter(Boolean).slice(0, 2).join(" · ");
      var descNote = "";
      if (!itemNotes) {
        if (kind === "insider") descNote = (r[2] ? "交易日 " + r[2] + " · " : "") + "查看 Form " + form + " 内部人持股变动明细";
        else if (kind === "ownership") descNote = form.indexOf("13D") >= 0 ? "5% 以上积极股东举牌/变动申报（13D）" : "5% 以上机构/被动持股申报（13G）";
        else if (r[6] && String(r[6]).toUpperCase() !== form) descNote = String(r[6]);
      }
      var rkey = "sec:" + cik + ":" + String(r[3] || (form + ":" + filed));
      if (seenKey[rkey]) return;
      seenKey[rkey] = true;
      all.push({
        key: rkey,
        kind: kind,
        badgeCls: secBadgeClass(form),
        ticker: primary.ticker,
        stockName: stockLabel,
        cik: cik,
        form: form,
        formZh: FORM_ZH[form] || form,
        filed: filed,
        reportDate: String(r[2] || ""),
        ageDays: isFinite(age) ? age : 999,
        itemNotes: itemNotes || descNote,
        url: fmtSecUrl(cik, r[3], r[4], form),
        read: isRead(rkey)
      });
    }

    Object.keys(cikToStocks).forEach(function (cik) {
      var stocks = cikToStocks[cik];
      var primary = stocks[0];
      var stockLabel = stocks.length > 1 ? stocks.map(function (x) { return x.name || x.ticker; })[0] + "（" + stocks.map(function (x) { return x.ticker; }).join("/") + "）" : (primary.name || primary.ticker);
      var entry = ciksMap[cik];
      if (!entry) return;
      if (Array.isArray(entry.f)) {
        entry.f.forEach(function (r) { pushRow(cik, primary, stockLabel, r, "filings"); });
      }
      if (Array.isArray(entry.own)) {
        entry.own.forEach(function (r) {
          var fm = String(r[0] || "").toUpperCase();
          var kind = SEC_INSIDER_FORMS[fm] ? "insider" : (SEC_INST_FORMS[fm] ? "ownership" : "");
          if (kind) pushRow(cik, primary, stockLabel, r, kind);
        });
      }
    });
    all.sort(function (a, b) {
      if (a.filed !== b.filed) return a.filed > b.filed ? -1 : 1;
      return 0;
    });

    var counts = { all: 0, filings: 0, insider: 0, ownership: 0 };
    all.forEach(function (x) {
      var inWin = x.ageDays >= -1 && x.ageDays <= SEC_RECENT_DAYS;
      if (inWin) {
        counts.all++;
        if (counts[x.kind] !== undefined) counts[x.kind]++;
      }
    });
    var totals = { all: all.length, filings: 0, insider: 0, ownership: 0 };
    all.forEach(function (x) { if (totals[x.kind] !== undefined) totals[x.kind]++; });

    var scope = prefs.secScope || "all";
    var scoped = scope === "all" ? all : all.filter(function (x) { return x.kind === scope; });
    var recent = scoped.filter(function (x) { return x.ageDays >= -1 && x.ageDays <= SEC_RECENT_DAYS; });
    var fallback = recent.length === 0;
    var baseList = fallback ? scoped : recent;
    var readCount = baseList.filter(function (x) { return x.read; }).length;
    var visible = prefs.hideRead ? baseList.filter(function (x) { return !x.read; }) : baseList;
    var limit = scope === "all" ? (fallback ? 6 : 10) : (fallback ? 6 : 12);
    return {
      items: visible.slice(0, limit),
      recentCount: recent.length,
      readCount: readCount,
      fallback: fallback,
      counts: counts,
      totals: totals
    };
  }

  // ---------------------------------------------------------------- 设置面板渲染
  function renderSettingsPanel() {
    if (!settingsOpen) return "";
    var moveBtns = MOVE_PRESETS.map(function (p) {
      var on = Math.abs(prefs.movePct - p) < 0.01;
      return '<button type="button" class="btn td-opt-btn' + (on ? " is-active" : "") + '" data-td-move-preset="' + p + '" aria-pressed="' + on + '">' + p + '%</button>';
    }).join("");
    var dayBtns = DAY_PRESETS.map(function (d) {
      var on = prefs.days === d;
      return '<button type="button" class="btn td-opt-btn' + (on ? " is-active" : "") + '" data-td-day-preset="' + d + '" aria-pressed="' + on + '">近 ' + d + ' 天</button>';
    }).join("");

    var secRows = prefs.order.map(function (id, idx) {
      var vis = !prefs.hidden[id];
      return '<div class="td-cfg-sec-row">' +
        '<label class="td-cfg-chk"><input type="checkbox" data-td-sec-vis="' + esc(id) + '"' + (vis ? " checked" : "") + '><span>' + esc(SECTION_LABELS[id] || id) + '</span></label>' +
        '<div class="td-cfg-ops">' +
          '<button type="button" class="btn td-mini-btn" data-td-sec-top="' + esc(id) + '"' + (idx === 0 ? " disabled" : "") + '>置顶</button>' +
          '<button type="button" class="btn td-mini-btn" data-td-sec-up="' + esc(id) + '"' + (idx === 0 ? " disabled" : "") + ' aria-label="上移">↑</button>' +
          '<button type="button" class="btn td-mini-btn" data-td-sec-down="' + esc(id) + '"' + (idx === prefs.order.length - 1 ? " disabled" : "") + ' aria-label="下移">↓</button>' +
        '</div>' +
      '</div>';
    }).join("");

    return '<section class="card td-settings" aria-label="今日关注偏好设置">' +
      '<div class="td-cfg-head">' +
        '<div><b>关注偏好设置</b><span class="muted small">自动保存在本机浏览器，立即生效</span></div>' +
        '<div class="td-cfg-head-acts">' +
          '<button type="button" class="btn td-mini-btn" data-td-reset-prefs="1">恢复默认</button>' +
          '<button type="button" class="btn td-mini-btn" data-td-toggle-settings="1">收起</button>' +
        '</div>' +
      '</div>' +
      (saveWarn ? '<div class="td-quiet-note">' + esc(saveWarn) + '</div>' : "") +
      '<div class="td-cfg-grid">' +
        '<div class="td-cfg-group">' +
          '<div class="td-cfg-lbl">单日涨跌幅异动阈值</div>' +
          '<div class="td-cfg-row">' + moveBtns +
            '<label class="td-cfg-custom">自定义 <input type="number" id="td-move-input" min="0.5" max="20" step="0.5" value="' + esc(prefs.movePct) + '" aria-label="自定义异动百分比">%</label>' +
          '</div>' +
        '</div>' +
        '<div class="td-cfg-group">' +
          '<div class="td-cfg-lbl">重点日程提前预警窗口</div>' +
          '<div class="td-cfg-row">' + dayBtns + '</div>' +
        '</div>' +
      '</div>' +
      '<div class="td-cfg-group" style="margin-top:12px">' +
        '<div class="td-cfg-lbl">板块显示与排序（勾选显隐，可置顶或调整先后顺序）</div>' +
        '<div class="td-cfg-sec-list">' + secRows + '</div>' +
      '</div>' +
    '</section>';
  }

  // ---------------------------------------------------------------- 各板块渲染
  function eventRowHtml(ev, todayStr, isToday) {
    var tm = TYPE_META[ev.type] || { label: ev.type, cls: "mc-t-fomc", macroSub: "" };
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
    var winDays = prefs.days;
    var head = '<div class="td-sec-head"><div><h3>今日与近 ' + winDays + ' 日重点日程</h3>' +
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
      h += '<div class="td-sub-lbl" style="margin-top:' + (evData.today.length ? "12px" : "0") + '">未来 ' + winDays + ' 天日程（' + evData.week.length + " 项）</div>";
      h += '<div class="td-ev-list">' + evData.week.map(function (ev) { return eventRowHtml(ev, todayStr, false); }).join("") + "</div>";
    }
    if (!evData.today.length && !evData.week.length) {
      h += '<div class="td-quiet-note">今天与未来 ' + winDays + ' 天暂无重大宏观公布或自选财报，以下为距离最近的关键节点倒计时：</div>';
      var fallbacks = [];
      if (evData.nextMacro) fallbacks.push(evData.nextMacro);
      if (evData.nextEarn) fallbacks.push(evData.nextEarn);
      if (fallbacks.length) {
        h += '<div class="td-ev-list">' + fallbacks.map(function (ev) { return eventRowHtml(ev, todayStr, false); }).join("") + "</div>";
      } else {
        h += '<p class="muted small" style="margin:6px 0 0">暂无待公布的日程记录。</p>';
      }
    } else if (!evData.today.length) {
      h += '<p class="muted small" style="margin:8px 0 0">今天暂无宏观公布或自选财报，上方已自动展示未来 ' + winDays + ' 天即将到来的节点。</p>';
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
    var LQ = window.StockLiveQuotes;
    var loading = LQ && typeof LQ.isLoading === "function" && LQ.isLoading();
    var lastTs = LQ && typeof LQ.lastUpdatedAt === "function" ? LQ.lastUpdatedAt() : 0;
    var clockTxt = lastTs ? "最近刷新 " + fmtBjClock(lastTs) : "";

    var head = '<div class="td-sec-head"><div><h3>自选与持仓今日异动</h3>' +
      '<span class="muted small">单日波动 ≥' + esc(prefs.movePct) + '%、逼近 52 周极值或触及目标/止损价触发预警' + (clockTxt ? " · " + esc(clockTxt) : "") + '</span></div>' +
      '<div class="td-head-btns">' +
        '<button type="button" class="btn td-more-btn" data-td-refresh-quotes="1"' + (loading ? " disabled" : "") + '>' + (loading ? "刷新中…" : "↻ 刷新行情") + '</button>' +
        '<button type="button" class="btn td-more-btn" data-td-tab="overview">全部对比 →</button>' +
      '</div></div>';

    var filterBar = '<div class="td-filter-bar" role="group" aria-label="行情异动筛选">' +
      '<button type="button" class="btn td-fbtn' + (prefs.moversFilter === "all" ? " is-active" : "") + '" data-td-mfilter="all" aria-pressed="' + (prefs.moversFilter === "all") + '">全部 (' + movers.all.length + ')</button>' +
      '<button type="button" class="btn td-fbtn' + (prefs.moversFilter === "held" ? " is-active" : "") + '" data-td-mfilter="held" aria-pressed="' + (prefs.moversFilter === "held") + '">仅持仓 (' + movers.held.length + ')</button>' +
      '<button type="button" class="btn td-fbtn' + (prefs.moversFilter === "alert" ? " is-active" : "") + '" data-td-mfilter="alert" aria-pressed="' + (prefs.moversFilter === "alert") + '">仅异动 (' + movers.alerts.length + ')</button>' +
    '</div>';

    var pfHtml = renderPortfolioStrip();
    var h = head + pfHtml + filterBar;

    var list = prefs.moversFilter === "held" ? movers.held : (prefs.moversFilter === "alert" ? movers.alerts : movers.all);

    if (!list.length) {
      var emptyMsg = prefs.moversFilter === "held"
        ? '暂未记录持仓，可前往「总览持仓」录入持仓后在此追踪当日盈亏与异动。'
        : prefs.moversFilter === "alert"
          ? '当前暂无触发 ≥' + esc(prefs.movePct) + '% 涨跌幅或 52 周极值预警的标的（可在「关注设置」中调低阈值）。'
          : '暂无自选股或持仓记录。';
      return '<section class="card td-section">' + h + '<div class="td-quiet-note" style="margin-bottom:0">' + emptyMsg + '</div></section>';
    }

    if (prefs.moversFilter === "all" && !movers.alerts.length) {
      h += '<div class="td-quiet-note">今日自选与持仓暂无 ≥' + esc(prefs.movePct) + '% 大幅异动或 52 周极值触发，以下按当日波动幅度排序速览：</div>';
    } else if (prefs.moversFilter === "all") {
      h += '<div class="td-sub-lbl">触发异动提醒（' + movers.alerts.length + ' 只） · 其余标的按波动幅度紧随其后</div>';
    }

    var cards = list.map(function (it) {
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

  function renderFeedControlsBar(totalReadCount) {
    var choices = activeStockChoices();
    var curTk = effectiveFeedTicker();
    var stockBtns = '<button type="button" class="btn td-fbtn' + (curTk === "ALL" ? " is-active" : "") + '" data-td-fticker="ALL" aria-pressed="' + (curTk === "ALL") + '">全部自选</button>' +
      choices.map(function (c) {
        return '<button type="button" class="btn td-fbtn' + (curTk === c.ticker ? " is-active" : "") + '" data-td-fticker="' + esc(c.ticker) + '" aria-pressed="' + (curTk === c.ticker) + '">' + esc(c.name) + "</button>";
      }).join("");
    var readTotal = Object.keys(readMap).length;
    var clearBtn = readTotal
      ? '<button type="button" class="btn td-fbtn' + (clearReadArmed ? " is-danger" : "") + '" data-td-clear-read="1">' + (clearReadArmed ? "再次点击确认清空" : "清空已读") + '</button>'
      : "";
    return '<div class="td-feed-toolbar">' +
      '<div class="td-filter-bar" role="group" aria-label="按自选股筛选资讯与公告">' + stockBtns + '</div>' +
      '<div class="td-read-ops">' +
        '<button type="button" class="btn td-fbtn' + (prefs.hideRead ? " is-active" : "") + '" data-td-toggle-hideread="1" aria-pressed="' + (!!prefs.hideRead) + '">' + (prefs.hideRead ? "仅看未读：开" : "隐藏已读") + (totalReadCount ? " (" + totalReadCount + ")" : "") + '</button>' +
        clearBtn +
      '</div>' +
    '</div>';
  }

  function renderNewsCard(newsData, includeToolbar, totalReadCount) {
    var sub = newsData.isRecent
      ? "近 48 小时内共 " + newsData.recentCount + " 条自选相关更新"
      : "近 48 小时暂无新资讯，以下为最近更新";
    var h = '<div class="td-sec-head"><div><h3>最新重要资讯</h3><span class="muted small">' + esc(sub) + "</span></div></div>";
    if (includeToolbar) h += renderFeedControlsBar(totalReadCount);
    if (!newsData.items.length) {
      var msg = prefs.hideRead && newsData.readCount > 0
        ? "当前筛选下的资讯已全部标为已读。"
        : "当前筛选下暂无自选股新闻数据。";
      return '<section class="card td-section">' + h + '<p class="muted small" style="margin:0">' + esc(msg) + "</p></section>";
    }
    h += '<ul class="td-feed">' + newsData.items.map(function (n) {
      var ageTag = n.ageDays <= 0 ? '<span class="td-pill-now">今日</span>' : (n.ageDays === 1 ? '<span class="td-pill-soft">昨日</span>' : "");
      var rawTag = n.untranslated ? '<span class="td-read-pill">原文 · 待译</span>' : "";
      var origBtn = n.hasZh
        ? '<button type="button" class="td-orig-btn" data-td-orig-toggle="1" aria-expanded="false">看原文</button>'
        : "";
      var origBox = n.hasZh
        ? '<div class="td-orig-box" lang="en" hidden>' + esc(n.titleOrig) + "</div>"
        : "";
      return '<li class="td-feed-item' + (n.read ? " is-read" : "") + '">' +
        '<div class="td-feed-meta">' +
          '<button type="button" class="td-stk-chip" data-td-stock="' + esc(n.ticker) + '" data-td-sub="filings">' + esc(n.stockName) + "</button>" +
          ageTag +
          (n.cat ? '<span class="td-cat">' + esc(n.cat) + "</span>" : "") +
          (n.read ? '<span class="td-read-pill">已读</span>' : "") +
          rawTag +
          '<span class="muted small">' + esc(n.date) + (n.source ? " · " + esc(n.source) : "") + "</span>" +
          '<span class="td-feed-ops">' +
            origBtn +
            '<button type="button" class="td-read-btn" data-td-read-toggle="' + esc(n.key) + '" title="' + (n.read ? "恢复未读" : "标为已读") + '">' + (n.read ? "未读" : "✓ 已读") + "</button>" +
          "</span>" +
        "</div>" +
        '<a class="td-feed-title" data-td-read-link="' + esc(n.key) + '" href="' + esc(safeUrl(n.url)) + '" target="_blank" rel="noopener noreferrer">' + esc(n.title) + " ↗</a>" +
        origBox +
      "</li>";
    }).join("") + "</ul>";
    return '<section class="card td-section">' + h + "</section>";
  }

  function renderSecCard(secData, includeToolbar, totalReadCount) {
    var scope = prefs.secScope || "all";
    var scopeLabel = scope === "insider" ? "内部人 Form 4" : scope === "ownership" ? "大股东 13D/13G" : scope === "filings" ? "定期/重大公告" : "全部重要申报";
    var sub = secState.loading && !secState.loaded
      ? "正在读取 SEC EDGAR 官方公告…"
      : secState.error
        ? "SEC 公告加载失败"
        : secData.fallback
          ? "近 " + SEC_RECENT_DAYS + " 天无新增" + scopeLabel + "，以下为自选美股最近披露"
          : "自选美股近 " + SEC_RECENT_DAYS + " 天内共 " + secData.recentCount + " 份" + scopeLabel;
    var secSrcPill = "";
    if (secState.loaded) {
      var snapDate = secState.snapUpdatedAt ? String(secState.snapUpdatedAt).slice(0, 10) : "";
      if (secState.liveCount > 0 && secState.totalCiks > 0 && secState.liveCount >= secState.totalCiks) {
        secSrcPill = '<span class="lq-tag lq-live" style="margin-left:6px">SEC EDGAR 实时直连</span>';
      } else if (secState.liveCount > 0) {
        secSrcPill = '<span class="lq-tag lq-live" style="margin-left:6px">SEC 部分直连（' + secState.liveCount + "/" + secState.totalCiks + '）</span>' + (snapDate ? '<span class="muted small" style="margin-left:4px">快照 ' + esc(snapDate) + "</span>" : "");
      } else if (snapDate) {
        secSrcPill = '<span class="lq-tag lq-snap" style="margin-left:6px">静态快照 ' + esc(snapDate) + "</span>";
      }
    }
    var h = '<div class="td-sec-head"><div><h3>SEC 近期重要公告' + secSrcPill + '</h3><span class="muted small">' + esc(sub) + "</span></div></div>";
    if (includeToolbar) h += renderFeedControlsBar(totalReadCount);

    var cnts = secData.counts || { all: 0, filings: 0, insider: 0, ownership: 0 };
    var tots = secData.totals || cnts;
    function cntSuffix(k) {
      var n = cnts[k] || 0;
      if (n > 0) return " (" + n + ")";
      var t = tots[k] || 0;
      return t > 0 ? " (" + t + ")" : "";
    }
    var scopeBar = '<div class="td-filter-bar td-sec-scopes" role="group" aria-label="SEC 公告类型筛选">' +
      [["all", "全部"], ["filings", "定期/重大"], ["insider", "内部人 Form 4"], ["ownership", "大股东 13D/13G"]].map(function (o) {
        var on = scope === o[0];
        return '<button type="button" class="btn td-fbtn' + (on ? " is-active" : "") + '" data-td-sec-scope="' + o[0] + '" aria-pressed="' + on + '">' + esc(o[1] + cntSuffix(o[0])) + "</button>";
      }).join("") +
    "</div>";

    if (secState.loading && !secState.loaded) {
      return '<section class="card td-section">' + h + '<p class="muted small" style="margin:0">加载中…</p></section>';
    }
    if (secState.error && !secState.loaded) {
      return '<section class="card td-section">' + h + '<div class="search-note">无法加载 data/sec_filings.json（' + esc(secState.error) + '）。<button type="button" class="btn" data-td-retry-sec="1" style="margin-left:8px">重试</button></div></section>';
    }
    h += scopeBar;
    if (!secData.items.length) {
      var msg = prefs.hideRead && secData.readCount > 0
        ? "当前筛选下的 SEC 公告已全部标为已读。"
        : (scope === "insider" || scope === "ownership") && secState.liveCount === 0
          ? "内部人 Form 4 与大股东 13D/13G 需浏览器直连 SEC EDGAR（当前仅展示静态快照，可稍后刷新重试）。"
          : "当前筛选下暂无对应 SEC 公告记录（仅美股向 SEC EDGAR 申报）。";
      return '<section class="card td-section">' + h + '<p class="muted small" style="margin:0">' + esc(msg) + "</p></section>";
    }
    h += '<ul class="td-feed">' + secData.items.map(function (f) {
      var isNew = f.ageDays <= NEWS_RECENT_DAYS;
      var badgeCls = f.badgeCls ? " " + esc(f.badgeCls) : "";
      return '<li class="td-feed-item' + (f.read ? " is-read" : "") + '">' +
        '<div class="td-feed-meta">' +
          '<button type="button" class="td-stk-chip" data-td-stock="' + esc(f.ticker) + '" data-td-sub="filings">' + esc(f.stockName) + "</button>" +
          '<span class="td-form-badge' + badgeCls + '">' + esc(f.form) + " · " + esc(f.formZh) + "</span>" +
          (isNew ? '<span class="td-pill-now">近48h</span>' : "") +
          (f.read ? '<span class="td-read-pill">已读</span>' : "") +
          '<span class="muted small">提交于 ' + esc(f.filed) + "</span>" +
          '<button type="button" class="td-read-btn" data-td-read-toggle="' + esc(f.key) + '" title="' + (f.read ? "恢复未读" : "标为已读") + '">' + (f.read ? "未读" : "✓ 已读") + "</button>" +
        "</div>" +
        '<div class="td-sec-line">' +
          '<a class="td-feed-title" data-td-read-link="' + esc(f.key) + '" href="' + esc(safeUrl(f.url)) + '" target="_blank" rel="noopener noreferrer">' +
            esc(f.itemNotes || (f.reportDate ? "报告期截止 " + f.reportDate : "打开 SEC 官方申报原件")) +
          " ↗</a>" +
        "</div>" +
      "</li>";
    }).join("") + "</ul>";
    return '<section class="card td-section">' + h + "</section>";
  }

  function renderOrderedSections(evData, movers, newsData, secData, todayStr) {
    var visible = prefs.order.filter(function (k) { return !prefs.hidden[k]; });
    if (!visible.length) {
      return '<section class="card td-section"><div class="td-quiet-note" style="margin-bottom:0">你已隐藏全部今日关注板块。<button type="button" class="btn td-mini-btn" data-td-toggle-settings="1" style="margin-left:8px">打开关注设置恢复显示</button></div></section>';
    }
    var totalRead = (newsData.readCount || 0) + (secData.readCount || 0);
    var out = [];
    var i = 0;
    while (i < visible.length) {
      var cur = visible[i];
      var next = visible[i + 1];
      // 当「最新资讯」与「SEC 公告」均开启且相邻时，公用顶部筛选条并排双栏展示
      if ((cur === "news" && next === "sec") || (cur === "sec" && next === "news")) {
        var firstHtml = cur === "news" ? '<div data-td-sec-box="news">' + renderNewsCard(newsData, false, totalRead) + "</div>" : '<div data-td-sec-box="sec">' + renderSecCard(secData, false, totalRead) + "</div>";
        var secondHtml = next === "news" ? '<div data-td-sec-box="news">' + renderNewsCard(newsData, false, totalRead) + "</div>" : '<div data-td-sec-box="sec">' + renderSecCard(secData, false, totalRead) + "</div>";
        out.push('<div class="td-feed-group">' + renderFeedControlsBar(totalRead) + '<div class="td-two-col">' + firstHtml + secondHtml + "</div></div>");
        i += 2;
        continue;
      }
      if (cur === "schedule") out.push('<div data-td-sec-box="schedule">' + renderScheduleSection(evData, todayStr) + "</div>");
      else if (cur === "movers") out.push('<div data-td-sec-box="movers">' + renderMoversSection(movers) + "</div>");
      else if (cur === "news") out.push('<div data-td-sec-box="news">' + renderNewsCard(newsData, true, totalRead) + "</div>");
      else if (cur === "sec") out.push('<div data-td-sec-box="sec">' + renderSecCard(secData, true, totalRead) + "</div>");
      i += 1;
    }
    return out.join("");
  }

  var GEAR_SVG = '<svg class="td-ic" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';

  function renderHtml() {
    var todayStr = bjToday();
    var evData = collectEvents(todayStr);
    var movers = collectMovers();
    var newsData = collectNews(todayStr);
    var secData = collectSecFilings(todayStr);
    var staleTxt = SD.staleSummary ? SD.staleSummary() : "";
    var hiddenCount = ALL_SECTIONS.filter(function (k) { return !!prefs.hidden[k]; }).length;
    var hubBtnHtml = window.StockNotes && typeof window.StockNotes.renderHubBtn === "function" ? window.StockNotes.renderHubBtn() : "";

    var hero = '<header class="td-head">' +
      '<div class="td-head-top">' +
        '<div class="td-title-grp">' +
          '<h2 class="stock-title">今日关注</h2>' +
          '<span class="td-date">' + esc(bjHeaderDate(todayStr)) + "</span>" +
        "</div>" +
        '<div class="td-head-acts">' +
          hubBtnHtml +
          '<button type="button" class="btn td-cfg-trigger' + (settingsOpen ? " is-active" : "") + '" data-td-toggle-settings="1" aria-expanded="' + settingsOpen + '">' + GEAR_SVG + '<span>关注设置</span></button>' +
        "</div>" +
      "</div>" +
      '<div class="td-kpi-grid">' +
        '<button type="button" class="td-kpi-card' + (evData.today.length ? " is-hot" : "") + '" data-td-jump="schedule"><span class="td-kpi-lbl">今日日程</span><b class="td-kpi-num">' + evData.today.length + "</b></button>" +
        '<button type="button" class="td-kpi-card' + (evData.week.length ? " is-hot" : "") + '" data-td-jump="schedule"><span class="td-kpi-lbl">近' + prefs.days + '日日程</span><b class="td-kpi-num">' + evData.week.length + "</b></button>" +
        '<button type="button" class="td-kpi-card' + (movers.alerts.length ? " is-hot" : "") + '" data-td-jump="movers"><span class="td-kpi-lbl">行情异动</span><b class="td-kpi-num">' + movers.alerts.length + "</b></button>" +
        '<button type="button" class="td-kpi-card' + (newsData.globalRecentCount ? " is-accent" : "") + '" data-td-jump="news"><span class="td-kpi-lbl">近48h资讯</span><b class="td-kpi-num">' + newsData.globalRecentCount + "</b></button>" +
      "</div>" +
    "</header>";

    var hiddenNotice = (!settingsOpen && hiddenCount > 0)
      ? '<div class="td-hidden-bar">已隐藏 ' + hiddenCount + ' 个板块 <button type="button" class="btn td-mini-btn" data-td-toggle-settings="1">调整显示</button></div>'
      : "";

    var staleBanner = staleTxt
      ? '<div class="stale-banner">缓存提示：' + esc(staleTxt) + '。可点击顶栏「刷新数据」重新同步最新数据。</div>'
      : "";

    return '<div class="td-wrap">' +
      hero +
      '<div data-td-pulse-box="1">' + renderMarketPulse() + "</div>" +
      renderSettingsPanel() +
      hiddenNotice +
      staleBanner +
      renderOrderedSections(evData, movers, newsData, secData, todayStr) +
    "</div>";
  }

  function captureTodayFocus() {
    if (!hostEl) return null;
    var ae = document.activeElement;
    if (!ae || !hostEl.contains || !hostEl.contains(ae)) return null;
    if (ae.id) return { id: ae.id };
    var attrs = [];
    if (ae.attributes) {
      for (var i = 0; i < ae.attributes.length; i++) {
        var nm = ae.attributes[i].name;
        if (nm && nm.indexOf("data-td-") === 0) attrs.push([nm, ae.attributes[i].value]);
      }
    }
    if (!attrs.length) return null;
    return { tag: ae.tagName, attrs: attrs };
  }

  function restoreTodayFocus(snap) {
    if (!snap || !hostEl) return;
    var target = null;
    if (snap.id && hostEl.querySelector) {
      var byId = document.getElementById(snap.id);
      if (byId && hostEl.contains && hostEl.contains(byId)) target = byId;
    } else if (snap.tag && snap.attrs && hostEl.querySelectorAll) {
      var list = hostEl.querySelectorAll(snap.tag);
      for (var i = 0; i < list.length; i++) {
        var el = list[i], ok = true;
        for (var j = 0; j < snap.attrs.length; j++) {
          if (el.getAttribute(snap.attrs[j][0]) !== snap.attrs[j][1]) { ok = false; break; }
        }
        if (ok) { target = el; break; }
      }
    }
    if (target && target.focus) try { target.focus({ preventScroll: true }); } catch (e) {}
  }

  function redrawIfActive() {
    if (!isTodayActive() || !hostEl || !hostEl.isConnected) return;
    var focusSnap = captureTodayFocus();
    hostEl.innerHTML = renderHtml();
    restoreTodayFocus(focusSnap);
  }

  // 实时行情/风向标/倒计时局部刷新：不重建新闻与设置区，避免打断“看原文”展开、输入框焦点与清空确认态
  function patchLiveDom(opts) {
    opts = opts || {};
    if (!isTodayActive() || !hostEl || !hostEl.isConnected || !hostEl.querySelector) return false;
    var movers = collectMovers();
    var mvBox = hostEl.querySelector('[data-td-sec-box="movers"]');
    if (mvBox) {
      var inMovers = document.activeElement && mvBox.contains && mvBox.contains(document.activeElement);
      var focusSnap = inMovers ? captureTodayFocus() : null;
      mvBox.innerHTML = renderMoversSection(movers);
      if (focusSnap) restoreTodayFocus(focusSnap);
    }
    var kpiMv = hostEl.querySelector('[data-td-jump="movers"]');
    if (kpiMv) {
      if (kpiMv.classList) kpiMv.classList.toggle("is-hot", movers.alerts.length > 0);
      var numEl = kpiMv.querySelector ? kpiMv.querySelector(".td-kpi-num") : null;
      if (numEl) numEl.textContent = String(movers.alerts.length);
    }
    var pulseBox = hostEl.querySelector('[data-td-pulse-box="1"]');
    if (pulseBox) {
      pulseBox.innerHTML = renderMarketPulse();
    }
    if (opts.includeSchedule) {
      var todayStr = bjToday();
      var evData = collectEvents(todayStr);
      var scBox = hostEl.querySelector('[data-td-sec-box="schedule"]');
      if (scBox) scBox.innerHTML = renderScheduleSection(evData, todayStr);
    }
    return true;
  }

  var autoTickTimer = null;
  function ensureAutoTick() {
    if (autoTickTimer || typeof setInterval !== "function") return;
    if (typeof document === "undefined" || typeof document.visibilityState !== "string") return;
    autoTickTimer = setInterval(function () {
      if (document.hidden || !isTodayActive() || !hostEl || !hostEl.isConnected) return;
      ensureMarketPulse(false);
      patchLiveDom({ includeSchedule: true });
    }, 60000);
    if (autoTickTimer && typeof autoTickTimer.unref === "function") autoTickTimer.unref();
  }

  function disarmClearRead() {
    clearReadArmed = false;
    if (clearReadTimer) { clearTimeout(clearReadTimer); clearReadTimer = null; }
  }

  function mount(appEl) {
    hostEl = appEl;
    disarmClearRead();
    triggerLiveData(false);
    ensureMacroEvents();
    ensureSecFilings();
    ensureAutoTick();
    appEl.innerHTML = renderHtml();
  }

  // ---------------------------------------------------------------- 事件交互
  function moveSection(id, delta) {
    var idx = prefs.order.indexOf(id);
    if (idx < 0) return;
    var to = idx + delta;
    if (to < 0 || to >= prefs.order.length) return;
    var tmp = prefs.order[to];
    prefs.order[to] = prefs.order[idx];
    prefs.order[idx] = tmp;
    savePrefs();
    redrawIfActive();
  }

  function pinSectionTop(id) {
    var idx = prefs.order.indexOf(id);
    if (idx <= 0) return;
    prefs.order.splice(idx, 1);
    prefs.order.unshift(id);
    savePrefs();
    redrawIfActive();
  }

  document.addEventListener("click", function (e) {
    if (!isTodayActive()) return;
    var link = e.target && e.target.closest ? e.target.closest("[data-td-read-link]") : null;
    if (link) {
      var lkey = link.getAttribute("data-td-read-link");
      if (lkey && !isRead(lkey)) {
        markRead(lkey, true);
        // 延迟一帧重绘，不阻断浏览器新标签页打开链接
        setTimeout(redrawIfActive, 0);
      }
      return;
    }

    var origBtn = e.target && e.target.closest ? e.target.closest("[data-td-orig-toggle]") : null;
    if (origBtn) {
      var li = origBtn.closest ? origBtn.closest(".td-feed-item") : null;
      var box = li ? li.querySelector(".td-orig-box") : null;
      if (box) {
        var opening = box.hidden;
        box.hidden = !opening;
        origBtn.setAttribute("aria-expanded", String(opening));
        origBtn.textContent = opening ? "收起原文" : "看原文";
      }
      return;
    }

    var t = e.target && e.target.closest ? e.target.closest(
      "[data-td-event],[data-td-stock],[data-td-tab],[data-td-jump],[data-td-retry-macro],[data-td-retry-sec]," +
      "[data-td-toggle-settings],[data-td-reset-prefs],[data-td-move-preset],[data-td-day-preset]," +
      "[data-td-sec-top],[data-td-sec-up],[data-td-sec-down],[data-td-mfilter],[data-td-fticker],[data-td-sec-scope]," +
      "[data-td-refresh-quotes],[data-td-refresh-pulse],[data-td-toggle-pulse]," +
      "[data-td-read-toggle],[data-td-toggle-hideread],[data-td-clear-read]"
    ) : null;
    if (clearReadArmed && (!t || !t.hasAttribute("data-td-clear-read"))) {
      disarmClearRead();
      if (!t) { redrawIfActive(); return; }
    }
    if (!t) return;

    if (t.hasAttribute("data-td-sec-scope")) {
      var sc = t.getAttribute("data-td-sec-scope");
      if (sc === "all" || sc === "filings" || sc === "insider" || sc === "ownership") {
        prefs.secScope = sc;
        savePrefs();
        redrawIfActive();
      }
      return;
    }

    if (t.hasAttribute("data-td-refresh-pulse")) {
      ensureMarketPulse(true);
      return;
    }
    if (t.hasAttribute("data-td-toggle-pulse")) {
      prefs.pulseCollapsed = !prefs.pulseCollapsed;
      savePrefs();
      redrawIfActive();
      return;
    }

    if (t.hasAttribute("data-td-jump")) {
      var secKey = t.getAttribute("data-td-jump");
      if (secKey && hostEl) {
        if (prefs.hidden[secKey]) {
          settingsOpen = true;
          redrawIfActive();
        } else {
          var targetBox = hostEl.querySelector('[data-td-sec-box="' + secKey + '"]');
          if (targetBox) {
            var groupEl = targetBox.closest ? targetBox.closest(".td-feed-group") : null;
            var scrollEl = (groupEl && (groupEl.querySelector("[data-td-sec-box]") === targetBox || window.innerWidth > 900)) ? groupEl : targetBox;
            if (scrollEl && scrollEl.scrollIntoView) scrollEl.scrollIntoView({ behavior: "smooth", block: "start" });
          }
        }
      }
      return;
    }

    if (t.hasAttribute("data-td-toggle-settings")) {
      settingsOpen = !settingsOpen;
      redrawIfActive();
      return;
    }
    if (t.hasAttribute("data-td-reset-prefs")) {
      prefs = defaultPrefs();
      savePrefs();
      redrawIfActive();
      return;
    }
    if (t.hasAttribute("data-td-move-preset")) {
      var mp = Number(t.getAttribute("data-td-move-preset"));
      if (isFinite(mp) && mp >= 0.5 && mp <= 20) {
        prefs.movePct = Math.round(mp * 10) / 10;
        savePrefs();
        redrawIfActive();
      }
      return;
    }
    if (t.hasAttribute("data-td-day-preset")) {
      var dy = Number(t.getAttribute("data-td-day-preset"));
      if (isFinite(dy) && dy >= 1 && dy <= 90) {
        prefs.days = Math.round(dy);
        savePrefs();
        redrawIfActive();
      }
      return;
    }
    if (t.hasAttribute("data-td-sec-top")) { pinSectionTop(t.getAttribute("data-td-sec-top")); return; }
    if (t.hasAttribute("data-td-sec-up")) { moveSection(t.getAttribute("data-td-sec-up"), -1); return; }
    if (t.hasAttribute("data-td-sec-down")) { moveSection(t.getAttribute("data-td-sec-down"), 1); return; }

    if (t.hasAttribute("data-td-mfilter")) {
      var mf = t.getAttribute("data-td-mfilter");
      if (mf === "all" || mf === "held" || mf === "alert") {
        prefs.moversFilter = mf;
        savePrefs();
        redrawIfActive();
      }
      return;
    }
    if (t.hasAttribute("data-td-fticker")) {
      prefs.feedTicker = t.getAttribute("data-td-fticker") || "ALL";
      savePrefs();
      redrawIfActive();
      return;
    }
    if (t.hasAttribute("data-td-refresh-quotes")) {
      triggerLiveData(true);
      redrawIfActive();
      return;
    }
    if (t.hasAttribute("data-td-read-toggle")) {
      var rkey = t.getAttribute("data-td-read-toggle");
      markRead(rkey, !isRead(rkey));
      redrawIfActive();
      return;
    }
    if (t.hasAttribute("data-td-toggle-hideread")) {
      prefs.hideRead = !prefs.hideRead;
      savePrefs();
      redrawIfActive();
      return;
    }
    if (t.hasAttribute("data-td-clear-read")) {
      if (!clearReadArmed) {
        clearReadArmed = true;
        clearReadTimer = setTimeout(function () {
          clearReadArmed = false;
          clearReadTimer = null;
          redrawIfActive();
        }, 4000);
        redrawIfActive();
        return;
      }
      disarmClearRead();
      clearReadMap();
      redrawIfActive();
      return;
    }

    if (t.hasAttribute("data-td-retry-macro")) {
      macroState.loaded = false;
      macroState.loading = false;
      macroState.error = "";
      ensureMacroEvents(true);
      redrawIfActive();
      return;
    }
    if (t.hasAttribute("data-td-retry-sec")) {
      if (SD.invalidateJsonCache) SD.invalidateJsonCache("data/sec_filings.json");
      secState.loaded = false;
      secState.loading = false;
      secState.error = "";
      ensureSecFilings(true);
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
        var hMap = window.StockPortfolio && window.StockPortfolio.getAll ? window.StockPortfolio.getAll() : {};
        var hName = (hMap[tk] && hMap[tk].name) || tk;
        SD.state.stockSub = sub;
        window.StockDashHooks.openPreview(tk, hName);
      }
      window.scrollTo({ top: 0, behavior: "auto" });
    }
  });

  document.addEventListener("change", function (e) {
    if (!isTodayActive()) return;
    var el = e.target;
    if (!el) return;
    if (el.hasAttribute && el.hasAttribute("data-td-sec-vis")) {
      var id = el.getAttribute("data-td-sec-vis");
      if (ALL_SECTIONS.indexOf(id) >= 0) {
        if (el.checked) delete prefs.hidden[id];
        else prefs.hidden[id] = true;
        savePrefs();
        redrawIfActive();
      }
      return;
    }
    if (el.id === "td-move-input") {
      var v = Number(el.value);
      if (isFinite(v) && v >= 0.5 && v <= 20) {
        prefs.movePct = Math.round(v * 10) / 10;
        savePrefs();
        redrawIfActive();
      } else {
        el.value = String(prefs.movePct);
      }
    }
  });

  document.addEventListener("keydown", function (e) {
    if (!isTodayActive()) return;
    if (e.key === "Escape") {
      if (document.querySelector(".earn-modal:not([hidden])")) return;
      if (settingsOpen || clearReadArmed) {
        e.preventDefault();
        settingsOpen = false;
        disarmClearRead();
        redrawIfActive();
      }
      return;
    }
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
      ensureMacroEvents(true);
      redrawIfActive();
    }
  });
  // 异步缓存检查完成后同步刷新「今日关注」顶部的缓存提示条
  document.addEventListener("stockdash:stalechecked", function () {
    redrawIfActive();
  });

  window.StockDashHooks = window.StockDashHooks || {};
  window.StockDashHooks.renderToday = mount;
  window.StockToday = {
    mount: mount,
    patchLiveDom: patchLiveDom,
    getPrefs: function () { return sanitizePrefs(prefs); },
    parsePulseCnbc: parsePulseCnbc,
    parsePulseTencent: parsePulseTencent,
    fmtPulseDelta: fmtPulseDelta,
    pulseItems: PULSE_ITEMS,
    compactSecSub: compactSecSub,
    fmtSecUrl: fmtSecUrl,
    collectSecFilings: collectSecFilings,
    refresh: function () {
      if (SD.invalidateJsonCache) {
        ["data/sec_filings.json", "data/stocks.json", "data/fomc.json", "data/nfp.json", "data/cpi.json", "data/pce.json"].forEach(function (p) {
          SD.invalidateJsonCache(p);
        });
      }
      macroState.loaded = false;
      secState.loaded = false;
      ensureMacroEvents(true);
      ensureSecFilings(true);
      triggerLiveData(true);
      redrawIfActive();
    }
  };
})();
