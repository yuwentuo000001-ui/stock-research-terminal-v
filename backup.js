/* 全量本地数据 JSON 备份与恢复中心
 *  - 聚合本机全部投研数据：自选股、持仓与交易/分红/净值快照、研究笔记、同业对比组、三市场自建筛选卡片、今日关注偏好、K 线偏好、界面与日历偏好
 *  - 安全隔离：绝不读取、导出或写入 GitHub PAT (stockdash_gh_pat_v1) 与 Finnhub API Key (stockdash.finnhubKey.v1) 等敏感凭据
 *  - 支持 .json 文件下载 / 复制文本、上传或粘贴解析差异核对表、按模块勾选恢复（覆盖 / 合并模式）
 */
(function () {
  "use strict";

  var SCHEMA = "stock-research-terminal.backup.v1";
  var FORBIDDEN_KEYS = {
    "stockdash_gh_pat_v1": 1,
    "stockdash.finnhubKey.v1": 1,
    "stockdash_refresh_track_v1": 1,
    "stockdash_macro_partial_v1": 1
  };
  var MODULE_DEFS = [
    { key: "watchlist", label: "自选股与排序", desc: "自选代码列表及自定义标的名称/市场元数据" },
    { key: "portfolio", label: "持仓、交易、分红与净值快照", desc: "全部持仓成本、分批买卖流水、现金分红与每日净值曲线" },
    { key: "notes", label: "个股研究笔记与交易计划", desc: "立场、目标价、止损位、核心逻辑、催化剂与风险" },
    { key: "compare", label: "同业对比股票组", desc: "当前对比标的列表与对比区间" },
    { key: "screenerCards", label: "公司筛选自建卡片（美/A/港）", desc: "三个市场手动收藏或自建的筛选标的卡片" },
    { key: "todayPrefs", label: "今日关注偏好", desc: "异动阈值、日程窗口、板块顺序显隐与 SEC 分类偏好" },
    { key: "klinePrefs", label: "K 线周期与指标偏好", desc: "周期、复权、均线/MACD/RSI/相对强弱等副图设置" },
    { key: "layoutPrefs", label: "主题、布局与日历视图", desc: "深浅色主题、个股栏数、模块折叠与宏观日历视图偏好" }
  ];

  function esc(s) {
    var SD = window.StockDash;
    if (SD && typeof SD.esc === "function") return SD.esc(s);
    return String(s === null || s === undefined ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function todayYmd() {
    var SD = window.StockDash;
    if (SD && typeof SD.bjToday === "function") return SD.bjToday();
    return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  }

  function lsReadJson(key, fallback) {
    if (FORBIDDEN_KEYS[key]) return fallback;
    try {
      var raw = localStorage.getItem(key);
      if (raw === null || raw === undefined || raw === "") return fallback;
      return JSON.parse(raw);
    } catch (e) {
      return fallback;
    }
  }
  function lsReadStr(key, fallback) {
    if (FORBIDDEN_KEYS[key]) return fallback;
    try {
      var v = localStorage.getItem(key);
      return v === null || v === undefined ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }
  function lsWriteJson(key, val) {
    if (FORBIDDEN_KEYS[key]) return false;
    try {
      localStorage.setItem(key, JSON.stringify(val));
      return true;
    } catch (e) {
      return false;
    }
  }
  function lsWriteStr(key, val) {
    if (FORBIDDEN_KEYS[key]) return false;
    try {
      localStorage.setItem(key, String(val));
      return true;
    } catch (e) {
      return false;
    }
  }

  function stripForbidden(obj) {
    if (!obj || typeof obj !== "object") return obj;
    Object.keys(FORBIDDEN_KEYS).forEach(function (k) {
      if (Object.prototype.hasOwnProperty.call(obj, k)) delete obj[k];
    });
    return obj;
  }

  // =========================================================================
  // 1. 收集与统计（纯函数，可单测）
  // =========================================================================
  function collectBackup() {
    var wlRaw = lsReadJson("stockdash.watchlist.v1", null);
    var wlObj = null;
    if (wlRaw && Array.isArray(wlRaw.order)) {
      wlObj = { order: wlRaw.order.slice(), custom: wlRaw.custom && typeof wlRaw.custom === "object" ? Object.assign({}, wlRaw.custom) : {} };
    } else if (window.StockDash && window.StockDash.watchlist && typeof window.StockDash.watchlist.getOrder === "function") {
      wlObj = { order: window.StockDash.watchlist.getOrder().slice(), custom: {} };
    }

    var pfHoldings = null;
    var pfMeta = null;
    if (window.StockPortfolio) {
      if (typeof window.StockPortfolio.exportData === "function") pfHoldings = window.StockPortfolio.exportData();
      if (typeof window.StockPortfolio.exportMeta === "function") pfMeta = window.StockPortfolio.exportMeta();
    } else {
      pfHoldings = lsReadJson("stockdash.portfolio.v1", null);
      pfMeta = lsReadJson("stockdash.portfolio.meta.v1", null);
    }

    var notesData = null;
    if (window.StockNotes && typeof window.StockNotes.exportData === "function") {
      notesData = window.StockNotes.exportData();
    } else {
      notesData = lsReadJson("stockdash.notes.v1", null);
    }

    var compareData = lsReadJson("stockdash.compare.v1", null);
    var scUs = lsReadJson("stockdash.screener.cards.v1", null);
    var scCn = lsReadJson("stockdash.screener.cn.cards.v1", null);
    var scHk = lsReadJson("stockdash.screener.hk.cards.v1", null);
    var scMk = lsReadStr("stockdash.screener.market.v1", "");
    var screenerCards = (Array.isArray(scUs) || Array.isArray(scCn) || Array.isArray(scHk) || scMk)
      ? {
          us: Array.isArray(scUs) ? scUs : [],
          cn: Array.isArray(scCn) ? scCn : [],
          hk: Array.isArray(scHk) ? scHk : [],
          market: (scMk === "US" || scMk === "CN" || scMk === "HK") ? scMk : ""
        }
      : null;

    var todayPrefs = lsReadJson("stockdash.today.prefs.v1", null);
    var kPref = lsReadJson("stockdash.klinePref", null);
    var kInd = lsReadJson("stockdash.kline.ind.v1", null);
    var klinePrefs = (kPref || kInd) ? { pref: kPref || null, ind: kInd || null } : null;

    var theme = lsReadStr("stockdash.theme", "");
    var layout = lsReadJson("stockdash.layout.v1", null);
    var tabs = lsReadJson("stockdash.tabs.v1", null);
    var calFold = lsReadJson("stockdash.macroCal.fold.v1", null);
    var layoutPrefs = (theme || layout || tabs || calFold)
      ? {
          theme: (theme === "light" || theme === "dark") ? theme : "",
          layout: layout || null,
          tabs: tabs || null,
          calendar: calFold || null
        }
      : null;

    var modules = {};
    if (wlObj && wlObj.order.length) modules.watchlist = wlObj;
    if ((pfHoldings && Object.keys(pfHoldings).length) || pfMeta) {
      modules.portfolio = { holdings: pfHoldings || {}, meta: pfMeta || null };
    }
    if (notesData && Object.keys(notesData).length) modules.notes = notesData;
    if (compareData && Array.isArray(compareData.tickers) && compareData.tickers.length) modules.compare = compareData;
    if (screenerCards && (screenerCards.us.length || screenerCards.cn.length || screenerCards.hk.length || screenerCards.market)) {
      modules.screenerCards = screenerCards;
    }
    if (todayPrefs && typeof todayPrefs === "object") modules.todayPrefs = todayPrefs;
    if (klinePrefs) modules.klinePrefs = klinePrefs;
    if (layoutPrefs) modules.layoutPrefs = layoutPrefs;

    return {
      schema: SCHEMA,
      version: 1,
      app: "stock-research-terminal",
      exportedAt: new Date().toISOString(),
      excludedSecrets: ["githubPat", "finnhubApiKey"],
      modules: modules
    };
  }

  function summarizeModule(key, val) {
    if (!val || typeof val !== "object") return { present: false, text: "无数据", count: 0 };
    if (key === "watchlist") {
      var n = Array.isArray(val.order) ? val.order.length : 0;
      return { present: n > 0, text: n + " 只自选股", count: n };
    }
    if (key === "portfolio") {
      var hMap = val.holdings && typeof val.holdings === "object" ? val.holdings : {};
      var hCnt = Object.keys(hMap).length;
      var trCnt = 0;
      Object.keys(hMap).forEach(function (k) {
        if (hMap[k] && Array.isArray(hMap[k].trades)) trCnt += hMap[k].trades.length;
      });
      var snapCnt = val.meta && Array.isArray(val.meta.snaps) ? val.meta.snaps.length : 0;
      var parts = [hCnt + " 只持仓"];
      if (trCnt) parts.push(trCnt + " 笔流水");
      if (snapCnt) parts.push(snapCnt + " 天净值快照");
      return { present: hCnt > 0 || !!val.meta, text: parts.join(" · "), count: hCnt + snapCnt };
    }
    if (key === "notes") {
      var nc = Object.keys(val).length;
      return { present: nc > 0, text: nc + " 条研究笔记", count: nc };
    }
    if (key === "compare") {
      var cc = Array.isArray(val.tickers) ? val.tickers.length : 0;
      return { present: cc > 0, text: cc + " 只对比标的" + (val.range ? "（" + val.range + "）" : ""), count: cc };
    }
    if (key === "screenerCards") {
      var u = Array.isArray(val.us) ? val.us.length : 0;
      var c = Array.isArray(val.cn) ? val.cn.length : 0;
      var k = Array.isArray(val.hk) ? val.hk.length : 0;
      var tot = u + c + k;
      return { present: tot > 0 || !!val.market, text: "美 " + u + " / A " + c + " / 港 " + k + " 张", count: tot };
    }
    if (key === "todayPrefs") {
      return { present: true, text: "异动阈值 " + (val.movePct || 3) + "% · 日程 " + (val.days || 7) + " 天", count: 1 };
    }
    if (key === "klinePrefs") {
      var pr = val.pref || {};
      return { present: !!(val.pref || val.ind), text: "周期 " + (pr.tf || "day") + " · 含指标开关", count: 1 };
    }
    if (key === "layoutPrefs") {
      var lp = [];
      if (val.theme) lp.push(val.theme === "dark" ? "深色主题" : "浅色主题");
      if (val.calendar && val.calendar.viewMode === "grid") lp.push("日历月历视图");
      if (val.layout) lp.push("页面布局");
      return { present: lp.length > 0 || !!val.tabs, text: lp.length ? lp.join(" · ") : "界面偏好", count: 1 };
    }
    return { present: false, text: "无数据", count: 0 };
  }

  function summarizeBackup(doc) {
    var mods = (doc && doc.modules && typeof doc.modules === "object") ? doc.modules : {};
    var out = {};
    var activeCount = 0;
    MODULE_DEFS.forEach(function (d) {
      var s = summarizeModule(d.key, mods[d.key]);
      out[d.key] = s;
      if (s.present) activeCount++;
    });
    return { modules: out, activeCount: activeCount };
  }

  function parseBackupJson(rawText) {
    var txt = String(rawText || "").trim();
    if (!txt) return { ok: false, error: "请先选择备份 .json 文件或粘贴 JSON 内容。" };
    var obj;
    try {
      obj = JSON.parse(txt);
    } catch (e) {
      return { ok: false, error: "JSON 格式解析失败，请确认文件完整未被截断。" };
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      return { ok: false, error: "备份文件内容无效：根节点必须为 JSON 对象。" };
    }
    if (obj.schema !== SCHEMA && !(obj.modules && typeof obj.modules === "object")) {
      return { ok: false, error: "未识别的备份文件格式（缺少 schema 或 modules 字段）。" };
    }
    var rawMods = obj.modules && typeof obj.modules === "object" ? obj.modules : {};
    var cleanMods = {};
    MODULE_DEFS.forEach(function (d) {
      if (rawMods[d.key] && typeof rawMods[d.key] === "object") {
        cleanMods[d.key] = stripForbidden(Object.assign({}, rawMods[d.key]));
      }
    });
    var cleanDoc = {
      schema: obj.schema || SCHEMA,
      version: Number(obj.version) || 1,
      exportedAt: typeof obj.exportedAt === "string" ? obj.exportedAt : "",
      modules: cleanMods
    };
    var summary = summarizeBackup(cleanDoc);
    if (!summary.activeCount) {
      return { ok: false, error: "备份文件中没有识别到可恢复的有效模块数据。" };
    }
    return { ok: true, data: cleanDoc, summary: summary };
  }

  function mergeScreenerArr(curArr, incArr) {
    var out = Array.isArray(curArr) ? curArr.slice() : [];
    var seen = {};
    out.forEach(function (x) {
      var k = x && (x.id || x.ticker || x.symbol);
      if (k) seen[String(k).toUpperCase()] = true;
    });
    (Array.isArray(incArr) ? incArr : []).forEach(function (x) {
      if (!x || typeof x !== "object") return;
      var k = x.id || x.ticker || x.symbol;
      var ku = k ? String(k).toUpperCase() : "";
      if (ku && seen[ku]) return;
      if (ku) seen[ku] = true;
      out.push(x);
    });
    return out;
  }

  function applyBackup(doc, opts) {
    opts = opts || {};
    if (!doc || !doc.modules || typeof doc.modules !== "object") {
      return { ok: false, error: "备份数据无效。", applied: [] };
    }
    var mode = opts.mode === "merge" ? "merge" : "replace";
    var selected = Array.isArray(opts.selected) && opts.selected.length
      ? opts.selected
      : MODULE_DEFS.map(function (d) { return d.key; });
    var selMap = {};
    selected.forEach(function (k) { selMap[k] = true; });
    var mods = doc.modules;
    var applied = [];
    var warnings = [];

    // 1. watchlist
    if (selMap.watchlist && mods.watchlist && Array.isArray(mods.watchlist.order) && mods.watchlist.order.length) {
      var validRe = /^[A-Z0-9][A-Z0-9.\-]{0,15}$/;
      var incOrder = mods.watchlist.order.map(function (t) { return String(t || "").trim().toUpperCase(); }).filter(function (t) { return validRe.test(t); });
      var incCustom = mods.watchlist.custom && typeof mods.watchlist.custom === "object" ? mods.watchlist.custom : {};
      var curWl = lsReadJson("stockdash.watchlist.v1", { version: 1, order: [], custom: {} }) || { version: 1, order: [], custom: {} };
      var nextOrder = mode === "merge" && Array.isArray(curWl.order) ? curWl.order.slice() : [];
      var nextCustom = mode === "merge" && curWl.custom && typeof curWl.custom === "object" ? Object.assign({}, curWl.custom) : {};
      incOrder.forEach(function (tk) {
        if (nextOrder.indexOf(tk) < 0) nextOrder.push(tk);
        if (incCustom[tk] && typeof incCustom[tk] === "object") nextCustom[tk] = incCustom[tk];
      });
      if (nextOrder.length) {
        lsWriteJson("stockdash.watchlist.v1", { version: 1, order: nextOrder, custom: nextCustom });
        applied.push("自选股 (" + nextOrder.length + " 只)");
      }
    }

    // 2. portfolio
    if (selMap.portfolio && mods.portfolio && typeof mods.portfolio === "object") {
      var pfH = mods.portfolio.holdings && typeof mods.portfolio.holdings === "object" ? mods.portfolio.holdings : {};
      var pfM = mods.portfolio.meta && typeof mods.portfolio.meta === "object" ? mods.portfolio.meta : null;
      if (window.StockPortfolio && typeof window.StockPortfolio.importData === "function") {
        var pr = window.StockPortfolio.importData(pfH, mode === "merge" ? "merge" : "replace_empty");
        if (pr && !pr.ok) warnings.push("持仓导入提示：" + (pr.error || "部分条目被忽略"));
        if (pfM && typeof window.StockPortfolio.importMeta === "function") {
          window.StockPortfolio.importMeta(pfM);
        }
      } else {
        var prevH = mode === "merge" ? (lsReadJson("stockdash.portfolio.v1", {}) || {}) : {};
        lsWriteJson("stockdash.portfolio.v1", Object.assign(prevH, pfH));
        if (pfM) lsWriteJson("stockdash.portfolio.meta.v1", pfM);
      }
      applied.push("持仓与台账");
    }

    // 3. notes
    if (selMap.notes && mods.notes && typeof mods.notes === "object") {
      if (window.StockNotes && typeof window.StockNotes.importData === "function") {
        var nr = window.StockNotes.importData(mods.notes, mode === "merge" ? "merge" : "replace_empty");
        if (nr && !nr.ok) warnings.push("笔记导入提示：" + (nr.error || "未导入"));
      } else {
        var prevN = mode === "merge" ? (lsReadJson("stockdash.notes.v1", {}) || {}) : {};
        lsWriteJson("stockdash.notes.v1", Object.assign(prevN, mods.notes));
      }
      applied.push("研究笔记");
    }

    // 4. compare
    if (selMap.compare && mods.compare && Array.isArray(mods.compare.tickers)) {
      var cleanCmp = {
        tickers: mods.compare.tickers.slice(0, 4).map(function (t) { return String(t || "").trim().toUpperCase(); }).filter(Boolean),
        range: typeof mods.compare.range === "string" ? mods.compare.range : "1Y"
      };
      if (cleanCmp.tickers.length) {
        lsWriteJson("stockdash.compare.v1", cleanCmp);
        applied.push("同业对比组");
      }
    }

    // 5. screenerCards
    if (selMap.screenerCards && mods.screenerCards && typeof mods.screenerCards === "object") {
      var sc = mods.screenerCards;
      var maps = [
        ["us", "stockdash.screener.cards.v1"],
        ["cn", "stockdash.screener.cn.cards.v1"],
        ["hk", "stockdash.screener.hk.cards.v1"]
      ];
      maps.forEach(function (pair) {
        if (!Array.isArray(sc[pair[0]])) return;
        var next = mode === "merge" ? mergeScreenerArr(lsReadJson(pair[1], []), sc[pair[0]]) : sc[pair[0]];
        lsWriteJson(pair[1], next);
      });
      if (sc.market === "US" || sc.market === "CN" || sc.market === "HK") {
        lsWriteStr("stockdash.screener.market.v1", sc.market);
      }
      applied.push("筛选自建卡片");
    }

    // 6. todayPrefs
    if (selMap.todayPrefs && mods.todayPrefs && typeof mods.todayPrefs === "object") {
      lsWriteJson("stockdash.today.prefs.v1", mods.todayPrefs);
      applied.push("今日关注偏好");
    }

    // 7. klinePrefs
    if (selMap.klinePrefs && mods.klinePrefs && typeof mods.klinePrefs === "object") {
      if (mods.klinePrefs.pref && typeof mods.klinePrefs.pref === "object") lsWriteJson("stockdash.klinePref", mods.klinePrefs.pref);
      if (mods.klinePrefs.ind && typeof mods.klinePrefs.ind === "object") lsWriteJson("stockdash.kline.ind.v1", mods.klinePrefs.ind);
      applied.push("K 线偏好");
    }

    // 8. layoutPrefs
    if (selMap.layoutPrefs && mods.layoutPrefs && typeof mods.layoutPrefs === "object") {
      var lp = mods.layoutPrefs;
      if (lp.theme === "light" || lp.theme === "dark") {
        lsWriteStr("stockdash.theme", lp.theme);
        if (typeof document !== "undefined" && document.documentElement) {
          document.documentElement.setAttribute("data-theme", lp.theme);
        }
      }
      if (lp.layout && typeof lp.layout === "object") lsWriteJson("stockdash.layout.v1", lp.layout);
      if (lp.tabs && typeof lp.tabs === "object") lsWriteJson("stockdash.tabs.v1", lp.tabs);
      if (lp.calendar && typeof lp.calendar === "object") lsWriteJson("stockdash.macroCal.fold.v1", lp.calendar);
      applied.push("界面与日历偏好");
    }

    if (!applied.length) {
      return { ok: false, error: "所选模块在备份文件中均无有效数据，未执行写入。", applied: [] };
    }
    return { ok: true, applied: applied, warnings: warnings };
  }

  // =========================================================================
  // 2. 数据备份中心弹窗 UI
  // =========================================================================
  var modalEl = null;
  var lastFocus = null;
  var parsedImport = null; // { data, summary }
  var importMode = "replace";
  var selectedMods = {};
  var statusMsg = { text: "", kind: "" };

  function fmtExportTime(iso) {
    if (!iso) return "未知";
    var SD = window.StockDash;
    if (SD && typeof SD.fmtBjTime === "function") return SD.fmtBjTime(iso) + " UTC+8";
    return String(iso).slice(0, 19).replace("T", " ");
  }

  function renderPreviewHtml() {
    if (!parsedImport) return "";
    var localSnap = summarizeBackup(collectBackup());
    var incSum = parsedImport.summary;
    var rows = MODULE_DEFS.map(function (d) {
      var inc = incSum.modules[d.key];
      var cur = localSnap.modules[d.key];
      var disabled = !inc.present;
      var checked = !disabled && selectedMods[d.key] !== false;
      return '<tr class="' + (disabled ? "is-empty" : "") + '">' +
        '<td><label class="bk-chk"><input type="checkbox" data-bk-mod="' + esc(d.key) + '"' + (checked ? " checked" : "") + (disabled ? " disabled" : "") + '><span>' + esc(d.label) + "</span></label></td>" +
        '<td>' + esc(cur.text) + "</td>" +
        '<td><b>' + esc(inc.text) + "</b></td>" +
      "</tr>";
    }).join("");

    return '<div class="bk-preview">' +
      '<div class="bk-pv-head"><b>备份文件核对清单</b><span class="muted small">导出时间：' + esc(fmtExportTime(parsedImport.data.exportedAt)) + ' · 可恢复模块 ' + incSum.activeCount + " 项</span></div>" +
      '<div class="table-wrap"><table class="bk-table"><thead><tr><th>模块（勾选恢复）</th><th>当前本机</th><th>备份文件内容</th></tr></thead><tbody>' + rows + "</tbody></table></div>" +
      '<div class="bk-mode-row">' +
        '<span class="muted small">恢复策略：</span>' +
        '<div class="seg" role="group" aria-label="恢复策略">' +
          '<button type="button" data-bk-mode="replace" aria-pressed="' + (importMode === "replace") + '">覆盖所选模块</button>' +
          '<button type="button" data-bk-mode="merge" aria-pressed="' + (importMode === "merge") + '">合并保留现有</button>' +
        "</div>" +
        '<button type="button" class="btn em-btn-primary" data-bk-apply="1">确认恢复所选模块</button>' +
        '<button type="button" class="btn" data-bk-clear-pv="1">取消</button>' +
      "</div>" +
    "</div>";
  }

  function renderModal() {
    var m = ensureModal();
    var localDoc = collectBackup();
    var localSum = summarizeBackup(localDoc);
    var gridHtml = MODULE_DEFS.map(function (d) {
      var st = localSum.modules[d.key];
      return '<div class="bk-stat' + (st.present ? " has-data" : "") + '">' +
        '<div class="bk-stat-k">' + esc(d.label) + "</div>" +
        '<div class="bk-stat-v">' + esc(st.text) + "</div>" +
      "</div>";
    }).join("");

    var msgHtml = statusMsg.text
      ? '<div class="wl-msg ' + (statusMsg.kind === "err" ? "is-err" : "is-ok") + '" role="status">' + esc(statusMsg.text) + "</div>"
      : "";

    m.innerHTML = '<div class="em-backdrop" data-bk-close="1"></div>' +
      '<div class="em-dialog bk-dialog" role="dialog" aria-modal="true" aria-label="全量本地数据备份与恢复中心">' +
        '<div class="em-head">' +
          '<div class="em-titles">' +
            '<div class="em-company">全量本地数据备份中心</div>' +
            '<div class="em-sub">一键导出/恢复自选、持仓台账、净值快照、笔记、对比组、筛选卡片及界面偏好</div>' +
          "</div>" +
          '<button type="button" class="em-close" data-bk-close="1" aria-label="关闭">×</button>' +
        "</div>" +
        '<div class="em-body">' +
          msgHtml +
          '<section class="bk-sec">' +
            '<h4>1. 当前本机数据清单（共 ' + localSum.activeCount + ' 个活跃模块）</h4>' +
            '<div class="bk-stats-grid">' + gridHtml + "</div>" +
            '<div class="bk-actions">' +
              '<button type="button" class="btn em-btn-primary" data-bk-dl="1">⬇ 下载全量备份 (.json)</button>' +
              '<button type="button" class="btn" data-bk-copy="1">复制备份 JSON</button>' +
            "</div>" +
            '<p class="muted small bk-sec-note">安全说明：备份文件仅包含投研配置与台账，<b>已自动排除 GitHub Token 与 Finnhub API Key</b> 等敏感密钥。</p>' +
          "</section>" +
          '<section class="bk-sec">' +
            '<h4>2. 从备份文件或 JSON 文本恢复</h4>' +
            '<div class="bk-import-bar">' +
              '<label class="btn bk-file-btn">📂 选择 .json 备份文件<input id="bk-file-inp" type="file" accept=".json,application/json" hidden></label>' +
              '<button type="button" class="btn" data-bk-parse="1">解析下方 JSON 并核对差异</button>' +
            "</div>" +
            '<textarea id="bk-json-ta" class="wl-import-ta" rows="3" placeholder="或直接在此粘贴此前导出的全量备份 JSON 文本…" aria-label="粘贴备份 JSON"></textarea>' +
            renderPreviewHtml() +
          "</section>" +
        "</div>" +
      "</div>";
  }

  function ensureModal() {
    if (modalEl) return modalEl;
    modalEl = document.createElement("div");
    modalEl.className = "earn-modal bk-modal";
    modalEl.id = "bk-modal";
    modalEl.hidden = true;
    document.body.appendChild(modalEl);

    modalEl.addEventListener("change", function (e) {
      if (e.target && e.target.id === "bk-file-inp") {
        var file = e.target.files && e.target.files[0];
        if (!file) return;
        if (typeof file.text === "function") {
          file.text().then(function (txt) {
            handleParseText(String(txt || ""));
          }, function () {
            statusMsg = { text: "读取备份文件失败，请重试或直接粘贴 JSON 文本。", kind: "err" };
            renderModal();
          });
        } else if (typeof window.FileReader === "function") {
          var reader = new window.FileReader();
          reader.onload = function () {
            handleParseText(String(reader.result || ""));
          };
          reader.onerror = function () {
            statusMsg = { text: "读取备份文件失败，请重试或直接粘贴 JSON 文本。", kind: "err" };
            renderModal();
          };
          reader.readAsText(file, "utf-8");
        }
        return;
      }
      var chk = e.target && e.target.closest ? e.target.closest("[data-bk-mod]") : null;
      if (chk) {
        selectedMods[chk.getAttribute("data-bk-mod")] = !!chk.checked;
      }
    });

    modalEl.addEventListener("click", function (e) {
      if (e.target.hasAttribute("data-bk-close") || e.target.closest("[data-bk-close]")) {
        closeModal();
        return;
      }
      if (e.target.closest("[data-bk-dl]")) {
        var jsonStr = JSON.stringify(collectBackup(), null, 2);
        try {
          var blob = new Blob([jsonStr], { type: "application/json;charset=utf-8" });
          var url = URL.createObjectURL(blob);
          var a = document.createElement("a");
          a.href = url;
          a.download = "stock-research-backup-" + todayYmd() + ".json";
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
          statusMsg = { text: "已下载全量 JSON 备份文件（不含 Token / API Key）。", kind: "ok" };
        } catch (err) {
          statusMsg = { text: "当前浏览器不支持直接下载，请点击「复制备份 JSON」。", kind: "err" };
        }
        renderModal();
        return;
      }
      if (e.target.closest("[data-bk-copy]")) {
        var txt = JSON.stringify(collectBackup(), null, 2);
        var done = function (ok) {
          statusMsg = { text: ok ? "已复制全量备份 JSON 文本，可保存到备忘录或发至另一台设备。" : "复制失败，请点击「下载全量备份 (.json)」。", kind: ok ? "ok" : "err" };
          renderModal();
        };
        if (window.StockDash && typeof window.StockDash.copyText === "function") {
          window.StockDash.copyText(txt).then(done);
        } else if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(txt).then(function () { done(true); }, function () { done(false); });
        } else done(false);
        return;
      }
      if (e.target.closest("[data-bk-parse]")) {
        var ta = modalEl.querySelector("#bk-json-ta");
        handleParseText(ta ? ta.value : "");
        return;
      }
      var modeBtn = e.target.closest("[data-bk-mode]");
      if (modeBtn) {
        var md = modeBtn.getAttribute("data-bk-mode");
        if (md === "replace" || md === "merge") {
          importMode = md;
          renderModal();
        }
        return;
      }
      if (e.target.closest("[data-bk-clear-pv]")) {
        parsedImport = null;
        statusMsg = { text: "", kind: "" };
        renderModal();
        return;
      }
      if (e.target.closest("[data-bk-apply]")) {
        if (!parsedImport) return;
        var chosen = MODULE_DEFS.map(function (d) { return d.key; }).filter(function (k) {
          return parsedImport.summary.modules[k].present && selectedMods[k] !== false;
        });
        if (!chosen.length) {
          statusMsg = { text: "请至少勾选 1 个需要恢复的模块。", kind: "err" };
          renderModal();
          return;
        }
        var confirmTxt = importMode === "replace"
          ? "确定使用备份文件覆盖所选的 " + chosen.length + " 个模块数据吗？建议先下载一份当前本机备份留底。"
          : "确定将备份文件中所选的 " + chosen.length + " 个模块合并到当前本机数据吗？";
        if (typeof window.confirm === "function" && !window.confirm(confirmTxt)) return;
        var res = applyBackup(parsedImport.data, { selected: chosen, mode: importMode });
        if (!res.ok) {
          statusMsg = { text: res.error || "恢复失败。", kind: "err" };
          renderModal();
          return;
        }
        parsedImport = null;
        statusMsg = {
          text: "恢复完成（" + res.applied.join("、") + "）。建议刷新页面以确保全部模块偏好立即生效。" +
            (res.warnings && res.warnings.length ? " " + res.warnings.join("；") : ""),
          kind: "ok"
        };
        renderModal();
        if (window.StockDash && typeof window.StockDash.render === "function") {
          try { window.StockDash.render(); } catch (e2) {}
        }
        return;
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

  function handleParseText(raw) {
    var res = parseBackupJson(raw);
    if (!res.ok) {
      parsedImport = null;
      statusMsg = { text: res.error, kind: "err" };
      renderModal();
      return;
    }
    parsedImport = { data: res.data, summary: res.summary };
    selectedMods = {};
    MODULE_DEFS.forEach(function (d) {
      selectedMods[d.key] = !!res.summary.modules[d.key].present;
    });
    statusMsg = { text: "解析成功！请核对下方模块差异后点击「确认恢复所选模块」。", kind: "ok" };
    renderModal();
  }

  function openModal() {
    lastFocus = document.activeElement;
    parsedImport = null;
    statusMsg = { text: "", kind: "" };
    renderModal();
    modalEl.hidden = false;
    document.documentElement.classList.add("earn-lock");
    var c = modalEl.querySelector(".em-close");
    if (c) setTimeout(function () { c.focus(); }, 20);
  }

  function closeModal() {
    if (!modalEl || modalEl.hidden) return;
    modalEl.hidden = true;
    if (!document.querySelector(".earn-modal:not([hidden])")) document.documentElement.classList.remove("earn-lock");
    if (lastFocus && lastFocus.focus) try { lastFocus.focus({ preventScroll: true }); } catch (e) {}
    lastFocus = null;
  }

  if (typeof document !== "undefined" && document.addEventListener) {
    document.addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest("#backup-open,[data-backup-open]") : null;
      if (!btn) return;
      e.preventDefault();
      openModal();
    });
  }

  window.StockBackup = {
    SCHEMA: SCHEMA,
    FORBIDDEN_KEYS: FORBIDDEN_KEYS,
    MODULE_DEFS: MODULE_DEFS,
    collectBackup: collectBackup,
    summarizeBackup: summarizeBackup,
    parseBackupJson: parseBackupJson,
    applyBackup: applyBackup,
    openModal: openModal,
    closeModal: closeModal
  };
})();
