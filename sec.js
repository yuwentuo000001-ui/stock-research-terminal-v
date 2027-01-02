/* SEC 官方公告模块（第 6 个可拖拽模块）。
 *  - 公告列表：浏览器直接请求 SEC EDGAR 官方接口 https://data.sec.gov/submissions/CIK##########.json
 *    （实测该接口返回 Access-Control-Allow-Origin: *，普通 Chrome 可直接读取；公司提交后几分钟内即可看到）
 *  - 官方 XBRL 财报：data.sec.gov/api/xbrl/* 的响应没有 CORS 头，浏览器无法直接读取，
 *    因此使用 GitHub Actions 在服务端从 SEC 官方 companyfacts 批量包压缩生成的 XBRL 数据：
 *    默认追踪美股只下载 data/sec_xbrl_core.json（约 5 KB），搜索打开的其他美股按代码首字母
 *    按需下载 data/sec_xbrl_shards/<A-Z|other>.json 一个分片。
 *  - 兜底：直连失败时，追踪中的美股显示 data/sec_filings.json 中的公告快照；其他美股显示 SEC 官网直达链接。
 *  - 港股 / 韩股：SEC EDGAR 只覆盖在美国申报的公司，显示对应市场的公告入口。
 */
(function () {
  "use strict";
  var SD = window.StockDash;
  if (!SD) return;
  var esc = SD.esc;
  var H = window.StockDashHooks = window.StockDashHooks || {};

  var cikMap = null, cikLoading = null;
  var xbrl = null;        // 当前展示股票的 XBRL 视图 {updatedAt, ciks:{cik: company}}
  var snap = null, snapLoading = null;
  var subs = {};          // cik -> {status: loading|live|fail, data, at, error}
  var filter = "all";     // all | periodic | current | insider | ownership | xbrl
  var TTL = 5 * 60 * 1000;
  var seq = 0;

  var KEY_FORMS = { "10-K": 1, "10-K/A": 1, "10-Q": 1, "10-Q/A": 1, "8-K": 1, "8-K/A": 1, "20-F": 1, "20-F/A": 1, "6-K": 1, "6-K/A": 1, "40-F": 1, "40-F/A": 1, "10-KT": 1, "10-QT": 1 };
  var PERIODIC = { "10-K": 1, "10-K/A": 1, "10-Q": 1, "10-Q/A": 1, "20-F": 1, "20-F/A": 1, "40-F": 1, "40-F/A": 1, "10-KT": 1, "10-QT": 1 };
  var CURRENT = { "8-K": 1, "8-K/A": 1, "6-K": 1, "6-K/A": 1 };
  var INSIDER_FORMS = { "4": 1, "4/A": 1, "3": 1, "3/A": 1, "5": 1, "5/A": 1 };
  var INST_OWN_FORMS = {
    "SC 13D": 1, "SC 13D/A": 1, "SC 13G": 1, "SC 13G/A": 1,
    "SCHEDULE 13D": 1, "SCHEDULE 13D/A": 1, "SCHEDULE 13G": 1, "SCHEDULE 13G/A": 1
  };
  var FORM_DESC = {
    "10-K": "年度报告", "10-K/A": "年度报告（修订）", "10-Q": "季度报告", "10-Q/A": "季度报告（修订）",
    "8-K": "重大事件报告", "8-K/A": "重大事件报告（修订）", "20-F": "外国公司年度报告", "20-F/A": "外国公司年度报告（修订）",
    "6-K": "外国公司报告", "6-K/A": "外国公司报告（修订）", "40-F": "加拿大公司年度报告", "40-F/A": "加拿大公司年度报告（修订）",
    "10-KT": "过渡期年度报告", "10-QT": "过渡期季度报告",
    "4": "内部人持股变动（Form 4）", "4/A": "内部人持股变动（修订）",
    "3": "内部人初始持股申报（Form 3）", "3/A": "内部人初始持股申报（修订）",
    "5": "内部人年度持股汇总（Form 5）", "5/A": "内部人年度持股汇总（修订）",
    "SC 13D": "5% 以上积极大股东举牌（13D）", "SC 13D/A": "5% 以上积极大股东持股变动（13D/A）",
    "SC 13G": "5% 以上机构/被动持股申报（13G）", "SC 13G/A": "5% 以上机构/被动持股变动（13G/A）",
    "SCHEDULE 13D": "5% 以上积极大股东举牌（13D）", "SCHEDULE 13D/A": "5% 以上积极大股东持股变动（13D/A）",
    "SCHEDULE 13G": "5% 以上机构/被动持股申报（13G）", "SCHEDULE 13G/A": "5% 以上机构/被动持股变动（13G/A）"
  };
  var ITEMS = {
    "1.01": "签订重大协议", "1.02": "终止重大协议", "1.03": "破产或接管", "1.05": "重大网络安全事件",
    "2.01": "完成资产收购或处置", "2.02": "业绩公告（经营成果）", "2.03": "新增重大债务", "2.04": "债务加速到期",
    "2.05": "重组费用", "2.06": "重大资产减值", "3.01": "退市或上市规则通知", "3.02": "未登记股权出售", "3.03": "股东权利变更",
    "4.01": "更换会计师", "4.02": "此前财报不再可靠", "5.01": "控制权变更", "5.02": "董事或高管变动", "5.03": "章程或财年变更",
    "5.07": "股东投票结果", "7.01": "公平披露（FD）", "8.01": "其他重大事件", "9.01": "财务报表与附件"
  };

  function getJson(url) {
    if (SD && typeof SD.fetchJson === "function") return SD.fetchJson(url);
    return fetch(url, { cache: "no-cache" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
  }
  // ------------------------------------------------------------ XBRL 核心包 + 分片按需加载（sec.js 与 earnings.js 共用）
  var coreDoc = null, coreLoading = null;
  var shardDocs = {};      // key -> doc
  var shardLoading = {};   // key -> Promise
  var resolvedCik = {};    // ticker -> cik（已解析过的代码）

  function shardKey(t) {
    var c = String(t || "").trim().charAt(0).toUpperCase();
    return c >= "A" && c <= "Z" ? c : "other";
  }
  function tickerVariants(t) {
    t = String(t || "").trim().toUpperCase();
    var out = [t];
    [t.replace(/\./g, "-"), t.replace(/-/g, "."), t.replace(/\//g, "-"), t.replace(/\//g, ".")].forEach(function (v) { if (out.indexOf(v) < 0) out.push(v); });
    return out;
  }
  function lookupIn(map, t) {
    if (!map) return null;
    var vs = tickerVariants(t);
    for (var i = 0; i < vs.length; i++) if (map[vs[i]]) return map[vs[i]];
    return null;
  }
  function loadCore() {
    if (coreDoc) return Promise.resolve(coreDoc);
    if (!coreLoading) coreLoading = getJson("data/sec_xbrl_core.json").then(function (d) {
      coreDoc = d || { ciks: {} }; coreDoc.ciks = coreDoc.ciks || {}; coreDoc.tickers = coreDoc.tickers || {};
      return coreDoc;
    }, function () {
      // 失败不缓存：清除进行中的请求，下次调用重新尝试加载
      coreLoading = null;
      return { ciks: {}, tickers: {}, failed: true };
    });
    return coreLoading;
  }
  function loadShard(key) {
    if (shardDocs[key]) return Promise.resolve(shardDocs[key]);
    if (!shardLoading[key]) shardLoading[key] = getJson("data/sec_xbrl_shards/" + key + ".json").then(function (d) {
      d = d || {}; d.ciks = d.ciks || {}; d.tickers = d.tickers || {};
      shardDocs[key] = d;
      return d;
    }, function () {
      shardLoading[key] = null;
      return { ciks: {}, tickers: {}, failed: true };
    });
    return shardLoading[key];
  }
  function loadCik() {
    if (cikMap) return Promise.resolve(cikMap);
    if (!cikLoading) cikLoading = getJson("data/sec_cik.json").then(function (d) { cikMap = d.map || {}; return cikMap; }, function (e) { cikLoading = null; throw e; });
    return cikLoading;
  }
  function embeddedCik(t) {
    try {
      var list = (SD.state && SD.state.data && SD.state.data.stocks) || [];
      for (var i = 0; i < list.length; i++) {
        if (String(list[i].ticker).toUpperCase() === t && list[i].secFilings && list[i].secFilings.cik) return list[i].secFilings.cik;
      }
    } catch (e) {}
    return null;
  }
  /**
   * 返回某美股代码对应的 SEC 数据：{ ticker, cik, company, updatedAt, core, shard, cikMapFailed }
   *  - 默认追踪美股：只读 sec_xbrl_core.json（内存缓存），不下载任何分片，也不下载 sec_cik.json
   *  - 其他美股：按代码首字母只下载一个分片；CIK 取自分片内的 tickers 对照，
   *    分片里找不到时（例如没有 XBRL 数据的证券）才兜底下载 sec_cik.json 确认 CIK
   */
  function loadSecXbrlForTicker(ticker) {
    var t = String(ticker || "").trim().toUpperCase();
    return loadCore().then(function (core) {
      var coreList = core.coreTickers || [];
      var cik = lookupIn(core.tickers, t);
      var isCore = !!cik || coreList.indexOf(t) >= 0;
      if (!isCore && core.failed) {
        var emb = embeddedCik(t);
        if (emb) { cik = emb; isCore = true; }
      }
      if (isCore) {
        if (!cik) cik = embeddedCik(t);
        if (cik) resolvedCik[t] = cik;
        return { ticker: t, cik: cik, company: cik ? core.ciks[cik] || null : null, updatedAt: core.updatedAt, core: true, shard: null };
      }
      var key = shardKey(t);
      return loadShard(key).then(function (sh) {
        var c = lookupIn(sh.tickers, t);
        if (c) {
          resolvedCik[t] = c;
          return { ticker: t, cik: c, company: sh.ciks[c] || null, updatedAt: sh.updatedAt || core.updatedAt, core: false, shard: key };
        }
        return loadCik().then(function (m) {
          var c2 = lookupIn(m, t);
          if (c2) resolvedCik[t] = c2;
          return { ticker: t, cik: c2, company: c2 ? sh.ciks[c2] || null : null, updatedAt: sh.updatedAt || core.updatedAt, core: false, shard: key };
        }, function () {
          return { ticker: t, cik: null, company: null, updatedAt: sh.updatedAt, core: false, shard: key, cikMapFailed: true };
        });
      });
    });
  }
  window.loadSecXbrlForTicker = loadSecXbrlForTicker;
  window.StockSecXbrl = { loadForTicker: loadSecXbrlForTicker, shardKey: shardKey, loadedShards: function () { return Object.keys(shardDocs); } };

  function lookupCik(t) {
    t = String(t || "").toUpperCase();
    if (resolvedCik[t]) return resolvedCik[t];
    var c = lookupIn(coreDoc && coreDoc.tickers, t) || embeddedCik(t);
    if (c) return c;
    var sh = shardDocs[shardKey(t)];
    if (sh) { c = lookupIn(sh.tickers, t); if (c) return c; }
    return cikMap ? lookupIn(cikMap, t) : null;
  }

  function loadSnap() {
    if (snap) return Promise.resolve(snap);
    // [FIX-H9] 原先失败时永久缓存空对象 {ciks:{}} 且未清空 snapLoading，导致后续无法重试
    if (!snapLoading) snapLoading = getJson("data/sec_filings.json").then(function (d) { snap = d; return d; }, function () { snapLoading = null; return { ciks: {}, failed: true }; });
    return snapLoading;
  }

  function marketOf(s) {
    var t = String(s.ticker || "").toUpperCase();
    if (/\.HK$/.test(t) || (s.dynamic && s.meta && s.meta.market === "HK")) return "HK";
    if (/\.(SS|SZ|BJ)$/.test(t) || (s.dynamic && s.meta && s.meta.market === "CN")) return "CN";
    if (/\.(KS|KQ)$/.test(t) || (s.dynamic && s.meta && s.meta.market === "KR")) return "KR";
    if (/\.(T|TW|L)$/.test(t)) return "OTHER";
    return "US";
  }


  // ------------------------------------------------------------ submissions
  function cacheGet(cik) {
    try {
      var raw = sessionStorage.getItem("sec.sub." + cik);
      if (!raw) return null;
      var o = JSON.parse(raw);
      if (!o || !Array.isArray(o.own) || Date.now() - o.at > TTL) return null;
      return o;
    } catch (e) { return null; }
  }
  function cacheSet(cik, o) {
    try { sessionStorage.setItem("sec.sub." + cik, JSON.stringify(o)); } catch (e) {}
  }
  function compactSub(d) {
    var r = (d && d.filings && d.filings.recent) || {};
    var rows = [];
    var own = [];
    var insiderCnt = 0;
    var instCnt = 0;
    var n = (r.form || []).length;
    for (var i = 0; i < n && (rows.length < 60 || insiderCnt < 60 || instCnt < 30); i++) {
      var fm = r.form[i];
      if (KEY_FORMS[fm]) {
        if (rows.length < 60) {
          rows.push([fm, r.filingDate[i], (r.reportDate && r.reportDate[i]) || "", r.accessionNumber[i], (r.primaryDocument && r.primaryDocument[i]) || "",
            (r.items && r.items[i]) || "", (r.primaryDocDescription && r.primaryDocDescription[i]) || ""]);
        }
      } else if (INSIDER_FORMS[fm]) {
        if (insiderCnt < 60) {
          insiderCnt++;
          own.push([fm, r.filingDate[i], (r.reportDate && r.reportDate[i]) || "", r.accessionNumber[i], (r.primaryDocument && r.primaryDocument[i]) || "",
            (r.items && r.items[i]) || "", (r.primaryDocDescription && r.primaryDocDescription[i]) || ""]);
        }
      } else if (INST_OWN_FORMS[fm]) {
        if (instCnt < 30) {
          instCnt++;
          own.push([fm, r.filingDate[i], (r.reportDate && r.reportDate[i]) || "", r.accessionNumber[i], (r.primaryDocument && r.primaryDocument[i]) || "",
            (r.items && r.items[i]) || "", (r.primaryDocDescription && r.primaryDocDescription[i]) || ""]);
        }
      }
    }
    return { name: (d && d.name) || "", rows: rows, own: own, at: Date.now() };
  }
  function fetchSub(cik, force) {
    var cur = subs[cik];
    if (!force && cur && (cur.status === "live" || cur.status === "session_cache") && Date.now() - cur.at < TTL) return Promise.resolve(cur);
    if (!force && cur && cur.status === "loading") return cur.promise;
    if (!force) {
      var c = cacheGet(cik);
      if (c) { subs[cik] = { status: "session_cache", data: c, at: c.at }; return Promise.resolve(subs[cik]); }
    }
    var entry = { status: "loading" };
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = null;
    var timeoutP = new Promise(function (_, rej) {
      timer = setTimeout(function () { if (ctrl) ctrl.abort(); rej(new Error("请求超时")); }, 10000);
    });
    var reqOpts = { cache: force ? "reload" : "default" };
    if (ctrl) reqOpts.signal = ctrl.signal;
    entry.promise = Promise.race([
      fetch("https://data.sec.gov/submissions/CIK" + encodeURIComponent(cik) + ".json", reqOpts).then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      }),
      timeoutP
    ]).then(function (d) {
      clearTimeout(timer);
      var c = compactSub(d);
      cacheSet(cik, c);
      subs[cik] = { status: "live", data: c, at: c.at };
      return subs[cik];
    }).catch(function (e) {
      clearTimeout(timer);
      subs[cik] = { status: "fail", error: e && e.message ? e.message : String(e), at: Date.now() };
      return subs[cik];
    });
    subs[cik] = entry;
    return entry.promise;
  }

  // ------------------------------------------------------------ rendering helpers
  function safeUrl(u) { return SD && SD.safeUrl ? SD.safeUrl(u) : (/^https?:\/\//i.test(String(u || "")) ? String(u) : "#"); }
  function fmtD(d) {
    if (!d) return "—";
    var p = String(d).split("-");
    return p.length === 3 ? p[0] + "/" + p[1] + "/" + p[2] : d;
  }
  function docUrl(cik, row) {
    var cikInt = parseInt(cik, 10);
    var acc = String(row[3] || "").replace(/-/g, "");
    if (!isFinite(cikInt) || cikInt <= 0 || !acc) return "#";
    var base = "https://www.sec.gov/Archives/edgar/data/" + cikInt + "/" + encodeURIComponent(acc) + "/";
    var doc = String(row[4] || "");
    if (INSIDER_FORMS[row[0]] && /^xsl[^/]+\/[^/]+$/i.test(doc)) {
      return base + doc.split("/").map(encodeURIComponent).join("/");
    }
    if (doc.indexOf("/") >= 0) doc = doc.split("/").pop();   // xsl 渲染路径 -> 原始文件
    return doc ? base + encodeURIComponent(doc) : base;
  }
  function formClass(f) {
    f = String(f || "");
    if (f.indexOf("10-K") === 0 || f.indexOf("20-F") === 0 || f.indexOf("40-F") === 0) return "sec-f-annual";
    if (f.indexOf("10-Q") === 0) return "sec-f-quarter";
    if (f.indexOf("8-K") === 0) return "sec-f-8k";
    if (f.indexOf("6-K") === 0) return "sec-f-6k";
    if (INSIDER_FORMS[f]) return "sec-f-form4";
    if (INST_OWN_FORMS[f]) return f.indexOf("13D") >= 0 ? "sec-f-13d" : "sec-f-13g";
    return "";
  }
  function itemText(row) {
    var form = row[0], items = String(row[5] || "").split(",").map(function (x) { return x.trim(); }).filter(Boolean);
    var parts = [];
    if (items.length) {
      items.forEach(function (it) { parts.push(it + (ITEMS[it] ? " " + ITEMS[it] : "")); });
    }
    var desc = FORM_DESC[form] || "";
    var pd = row[6] && row[6] !== form ? row[6] : "";
    var main = parts.length ? parts.join("；") : desc;
    var earnings = items.indexOf("2.02") >= 0;
    return { text: main, extra: parts.length && desc ? desc : pd, earnings: earnings };
  }
  function extLink(label, url) {
    return '<a class="ext-link" href="' + esc(safeUrl(url)) + '" target="_blank" rel="noopener noreferrer">' + esc(label) + " ↗</a>";
  }
  function companyUrl(cik) { return "https://www.sec.gov/edgar/browse/?CIK=" + encodeURIComponent(cik); }

  function summarizeOwnership(own, nowMs) {
    var list = Array.isArray(own) ? own : [];
    var refMs = (typeof nowMs === "number" && isFinite(nowMs)) ? nowMs : Date.now();
    var cutoffMs = refMs - 90 * 86400000;
    var form4_90d = 0;
    var insiderTotal = 0;
    var instTotal = 0;
    var latestForm4Date = "";
    var latestInstDate = "";
    var latestInstForm = "";
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      if (!Array.isArray(r) || !r[0]) continue;
      var fm = r[0];
      var fd = String(r[1] || "");
      if (INSIDER_FORMS[fm]) {
        insiderTotal++;
        if (fm === "4" || fm === "4/A") {
          if (!latestForm4Date || fd > latestForm4Date) latestForm4Date = fd;
          var t = Date.parse(fd + "T00:00:00Z");
          if (isFinite(t) && t >= cutoffMs && t <= refMs + 86400000) form4_90d++;
        }
      } else if (INST_OWN_FORMS[fm]) {
        instTotal++;
        if (!latestInstDate || fd > latestInstDate) {
          latestInstDate = fd;
          latestInstForm = fm;
        }
      }
    }
    return {
      form4_90d: form4_90d,
      insiderTotal: insiderTotal,
      instTotal: instTotal,
      latestForm4Date: latestForm4Date,
      latestInstDate: latestInstDate,
      latestInstForm: latestInstForm
    };
  }

  function ownershipSummaryHtml(own) {
    var sum = summarizeOwnership(own);
    var f4Txt = sum.form4_90d > 0
      ? ("近 90 天 Form 4：<b>" + sum.form4_90d + "</b> 份" + (sum.latestForm4Date ? "（最新 " + esc(fmtD(sum.latestForm4Date)) + "）" : ""))
      : (sum.insiderTotal > 0 ? ("近 90 天 Form 4：<b>0</b> 份（历史 " + sum.insiderTotal + " 份）") : "近期无 Form 4 申报");
    var instTxt = sum.latestInstDate
      ? ("最新 13D/13G：<b>" + esc(fmtD(sum.latestInstDate)) + "</b>（" + esc(sum.latestInstForm) + " · 共 " + sum.instTotal + " 份）")
      : "近期无 13D/13G 申报";
    return '<div class="sec-own-summary" aria-label="内部人与大股东持股申报概览">' +
      '<button type="button" class="sec-own-chip' + (filter === "insider" ? " is-active" : "") + '" data-sec-filter="insider">' + f4Txt + "</button>" +
      '<button type="button" class="sec-own-chip' + (filter === "ownership" ? " is-active" : "") + '" data-sec-filter="ownership">' + instTxt + "</button>" +
    "</div>";
  }

  function filingsHtml(cik, rows, kind, own) {
    var srcList = (kind === "insider" || kind === "ownership") ? (own || []) : (rows || []);
    var list = srcList.filter(function (r) {
      if (kind === "periodic") return PERIODIC[r[0]];
      if (kind === "current") return CURRENT[r[0]];
      if (kind === "insider") return INSIDER_FORMS[r[0]];
      if (kind === "ownership") return INST_OWN_FORMS[r[0]];
      return true;
    }).slice(0, kind === "insider" ? 20 : 15);
    if (!list.length) {
      var emptyMsg = kind === "insider"
        ? "最近的 SEC 申报记录中没有内部人持股变动（Form 4/3/5）。"
        : kind === "ownership"
          ? "最近的 SEC 申报记录中没有 5% 以上大股东披露（SC 13D/13G）。"
          : "最近的 SEC 申报记录中没有此类公告。";
      return '<p class="muted small" style="margin:0">' + emptyMsg + "</p>";
    }
    var h = '<ul class="sec-list">';
    list.forEach(function (r) {
      var it = itemText(r);
      var metaDate = kind === "insider" && r[2]
        ? ("申报日 " + esc(fmtD(r[1])) + " · 交易日 " + esc(fmtD(r[2])))
        : ("申报日 " + esc(fmtD(r[1])) + (r[2] ? " · 报告期 " + esc(fmtD(r[2])) : ""));
      h += '<li class="sec-item">' +
        '<span class="sec-form ' + formClass(r[0]) + '">' + esc(r[0]) + "</span>" +
        '<div class="sec-item-main">' +
        '<div class="sec-item-title"><a href="' + esc(docUrl(cik, r)) + '" target="_blank" rel="noopener noreferrer">' + esc(it.text || r[0]) + " ↗</a>" +
        (it.earnings ? '<span class="sec-earn">业绩</span>' : "") + "</div>" +
        '<div class="sec-item-meta muted small">' + metaDate +
        (it.extra ? " · " + esc(it.extra) : "") + " · " + esc(r[3]) + "</div>" +
        "</div></li>";
    });
    return h + "</ul>";
  }

  var CUR_NAME = { USD: "美元", CNY: "人民币", TWD: "新台币", HKD: "港元", EUR: "欧元", JPY: "日元", KRW: "韩元", GBP: "英镑", CAD: "加元", ILS: "以色列谢克尔", BRL: "巴西雷亚尔", INR: "印度卢比" };
  function bigNum(v, cur) {
    if (typeof v !== "number" || !isFinite(v)) return "—";
    var a = Math.abs(v), sign = v < 0 ? "−" : "";
    if (cur === "USD" || !CUR_NAME[cur]) {
      if (a >= 1e9) return sign + (a / 1e9).toFixed(2) + " B";
      if (a >= 1e6) return sign + (a / 1e6).toFixed(1) + " M";
    }
    if (a >= 1e8) return sign + (a / 1e8).toFixed(2) + " 亿";
    if (a >= 1e4) return sign + (a / 1e4).toFixed(1) + " 万";
    return sign + a.toLocaleString("en-US");
  }
  function epsFmt(v) {
    if (typeof v !== "number" || !isFinite(v)) return "—";
    return (v < 0 ? "−" : "") + Math.abs(v).toFixed(2);
  }
  function parseIsoDayMs(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ""));
    if (!m) return NaN;
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }
  function computeXbrlMetrics(rows, kind) {
    var list = Array.isArray(rows) ? rows : [];
    var times = list.map(function (r) { return parseIsoDayMs(r && r[0]); });
    var minDays = kind === "a" ? 320 : 330;
    var maxDays = kind === "a" ? 410 : 400;
    return list.map(function (r, idx) {
      var rev = r && typeof r[2] === "number" && isFinite(r[2]) ? r[2] : null;
      var ni = r && typeof r[3] === "number" && isFinite(r[3]) ? r[3] : null;
      var netMargin = (rev !== null && rev > 0 && ni !== null) ? Math.round((ni / rev) * 1000) / 10 : null;
      var prev = null;
      var t0 = times[idx];
      if (isFinite(t0)) {
        for (var j = idx + 1; j < list.length; j++) {
          var t1 = times[j];
          if (!isFinite(t1)) continue;
          var diffDays = (t0 - t1) / 86400000;
          if (diffDays >= minDays && diffDays <= maxDays) { prev = list[j]; break; }
        }
      } else if (kind === "a" && idx + 1 < list.length) {
        prev = list[idx + 1];
      }
      var revYoY = null;
      if (prev && rev !== null && typeof prev[2] === "number" && isFinite(prev[2]) && prev[2] > 0) {
        revYoY = Math.round(((rev - prev[2]) / prev[2]) * 1000) / 10;
      }
      var niYoY = null, niTurn = null;
      if (prev && ni !== null && typeof prev[3] === "number" && isFinite(prev[3])) {
        var pni = prev[3];
        if (pni <= 0 && ni > 0) niTurn = "转盈";
        else if (pni > 0 && ni < 0) niTurn = "转亏";
        else if (pni > 0) niYoY = Math.round(((ni - pni) / pni) * 1000) / 10;
      }
      return { revYoY: revYoY, niYoY: niYoY, niTurn: niTurn, netMargin: netMargin };
    });
  }
  function yoyHtml(val, turnLabel) {
    if (turnLabel) return '<div class="sec-yoy ' + (turnLabel === "转盈" ? "up" : "down") + '">' + esc(turnLabel) + "</div>";
    if (typeof val !== "number" || !isFinite(val)) return "";
    var c = val > 0 ? "up" : val < 0 ? "down" : "";
    return '<div class="sec-yoy ' + c + '">' + (val > 0 ? "+" : val < 0 ? "−" : "") + Math.abs(val).toFixed(1) + "%</div>";
  }
  function renderXbrlTrendSvg(rows, cur) {
    var pts = (rows || []).slice(0, 8).filter(function (r) {
      return r && ((typeof r[2] === "number" && isFinite(r[2])) || (typeof r[3] === "number" && isFinite(r[3])));
    }).reverse();
    if (pts.length < 2) return "";
    var maxPos = 0, maxNeg = 0;
    pts.forEach(function (r) {
      var rev = typeof r[2] === "number" && isFinite(r[2]) ? r[2] : 0;
      var ni = typeof r[3] === "number" && isFinite(r[3]) ? r[3] : 0;
      if (rev > maxPos) maxPos = rev;
      if (ni > maxPos) maxPos = ni;
      if (ni < 0 && -ni > maxNeg) maxNeg = -ni;
    });
    if (maxPos <= 0 && maxNeg <= 0) return "";
    var W = 360, H = 88, padL = 8, padR = 8, padT = 10, padB = 20;
    var plotH = H - padT - padB;
    var span = (maxPos + maxNeg) || 1;
    var baseY = padT + (maxPos / span) * plotH;
    var step = (W - padL - padR) / pts.length;
    var barW = Math.max(6, Math.min(18, Math.floor((step - 8) / 2)));
    var svg = '<div class="sec-xbrl-trend"><div class="sec-xbrl-legend muted small">' +
      '<span><i class="sec-lg-rev"></i>营收</span><span><i class="sec-lg-ni"></i>净利润</span>' +
      '<span>最近 ' + pts.length + ' 期趋势</span></div>' +
      '<svg class="sec-xbrl-svg" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="XBRL 营收与净利润趋势">';
    svg += '<line x1="' + padL + '" y1="' + baseY.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + baseY.toFixed(1) + '" class="sec-xbrl-axis"/>';
    pts.forEach(function (r, idx) {
      var cx = padL + idx * step + step / 2;
      var rev = typeof r[2] === "number" && isFinite(r[2]) ? r[2] : null;
      var ni = typeof r[3] === "number" && isFinite(r[3]) ? r[3] : null;
      if (rev !== null && rev > 0) {
        var rh = Math.max(1.5, (rev / span) * plotH);
        svg += '<rect x="' + (cx - barW - 1).toFixed(1) + '" y="' + (baseY - rh).toFixed(1) + '" width="' + barW + '" height="' + rh.toFixed(1) + '" rx="2" class="sec-bar-rev"><title>' + esc(fmtD(r[0])) + " 营收 " + esc(bigNum(rev, cur)) + "</title></rect>";
      }
      if (ni !== null) {
        var nh = Math.max(1.5, (Math.abs(ni) / span) * plotH);
        var ny = ni >= 0 ? (baseY - nh) : baseY;
        svg += '<rect x="' + (cx + 1).toFixed(1) + '" y="' + ny.toFixed(1) + '" width="' + barW + '" height="' + nh.toFixed(1) + '" rx="2" class="' + (ni >= 0 ? "sec-bar-ni-pos" : "sec-bar-ni-neg") + '"><title>' + esc(fmtD(r[0])) + " 净利润 " + esc(bigNum(ni, cur)) + "</title></rect>";
      }
      var lbl = String(r[0] || "").slice(2, 7);
      svg += '<text x="' + cx.toFixed(1) + '" y="' + (H - 4) + '" text-anchor="middle" class="sec-xbrl-lbl">' + esc(lbl) + "</text>";
    });
    return svg + "</svg></div>";
  }
  function xbrlTable(rows, cur, title) {
    if (!rows || !rows.length) return "";
    var metrics = computeXbrlMetrics(rows, title === "q" ? "q" : "a");
    var h = '<div class="subhead"' + (title === "first" ? ' style="border-top:0;padding-top:0"' : "") + '><div class="h">' + (title === "q" ? "最近季度" : "最近财年") + "</div></div>";
    h += renderXbrlTrendSvg(rows, cur);
    h += '<div class="table-wrap"><table class="sec-xbrl"><thead><tr><th>报告期截止</th><th>营收 / 同比</th><th>净利润 / 同比</th><th>净利率</th><th>稀释每股收益</th><th>经营现金流</th><th>现金及等价物</th><th>来源</th></tr></thead><tbody>';
    rows.forEach(function (r, idx) {
      var m = metrics[idx] || {};
      var nmStr = typeof m.netMargin === "number" && isFinite(m.netMargin) ? ((m.netMargin < 0 ? "−" : "") + Math.abs(m.netMargin).toFixed(1) + "%") : "—";
      h += "<tr><td>" + esc(fmtD(r[0])) + "</td><td>" + bigNum(r[2], cur) + yoyHtml(m.revYoY, null) + "</td><td>" + bigNum(r[3], cur) + yoyHtml(m.niYoY, m.niTurn) + "</td><td>" + nmStr + "</td><td>" + epsFmt(r[4]) + "</td><td>" +
        bigNum(r[5], cur) + (r[9] ? '<span class="muted" title="由年初至今累计值推算的单季数">*</span>' : "") + "</td><td>" + bigNum(r[6], cur) + "</td><td>" +
        esc(r[7] || "") + '<div class="muted small">' + esc(fmtD(r[8])) + "</div></td></tr>";
    });
    return h + "</tbody></table></div>";
  }
  function xbrlHtml(cik) {
    // [FIX-H9] 原先 xbrl 为全局单对象，切股瞬间会误将加载中判为“暂无数据”；改用 xbrl.loadedCiks 区分“加载中”与“确实无数据”
    if (!xbrl || !xbrl.loadedCiks || !xbrl.loadedCiks[cik]) return '<p class="muted small">正在加载 SEC XBRL 财报…</p>';
    var c = xbrl.ciks && xbrl.ciks[cik];
    if (!c) {
      return '<div class="search-note">SEC 官方 XBRL 数据库中暂无该公司的结构化财务数据（部分新上市公司、基金或仅提交纸质/非 XBRL 文件的公司会出现这种情况）。可在 SEC 官网打开该公司的申报文件查看原始财报。</div>' +
        '<div class="ext-links">' + extLink("SEC EDGAR 公司页面", companyUrl(cik)) + "</div>";
    }
    var cur = c.cur || "USD";
    var h = '<div class="secondary small">SEC 官方 XBRL（' + esc(c.tax === "ifrs-full" ? "IFRS 准则" : "美国 GAAP 准则") + "）· 单位：" + esc(CUR_NAME[cur] ? CUR_NAME[cur] + " " : "") + esc(cur) +
      (c.n ? " · " + esc(c.n) : "") + "</div>";
    if (c.q && c.q.length) h += xbrlTable(c.q, cur, "q");
    if (c.a && c.a.length) h += xbrlTable(c.a, cur, "a");
    if (!(c.q && c.q.length)) {
      h += '<p class="note">该公司在 SEC 的 XBRL 数据中只有年度数据（常见于以 20-F / 40-F 申报的外国公司，季度业绩多以 6-K 发布且不一定附带 XBRL）。</p>';
    }
    var derived = (c.q || []).some(function (r) { return r[9]; });
    h += '<p class="note">数字直接取自公司向 SEC 提交的 XBRL 文件，为申报原值。' +
      (derived ? "带 * 的经营现金流由年初至今累计披露值相减推算为单季数。" : "") +
      "季度表中通常不含第四季度单季（多数公司不单独披露第四季度，全年数据见财年表）。" +
      (xbrl.updatedAt ? "XBRL 数据更新于 " + esc(String(xbrl.updatedAt).slice(0, 10)) + "。" : "") + "</p>";
    return h;
  }

  function pills() {
    var opts = [
      ["all", "全部重要公告"],
      ["periodic", "季报·年报 (10-Q/10-K/20-F)"],
      ["current", "业绩与重大公告 (8-K/6-K)"],
      ["insider", "内部人 Form 4"],
      ["ownership", "大股东 13D/13G"],
      ["xbrl", "官方 XBRL 财报"]
    ];
    return '<div class="filters sec-filters" role="group" aria-label="SEC 公告筛选">' + opts.map(function (o) {
      return '<button type="button" data-sec-filter="' + o[0] + '" aria-pressed="' + (filter === o[0]) + '">' + o[1] + "</button>";
    }).join("") + "</div>";
  }

  function hkHtml(s) {
    var code = String(s.ticker || "").replace(/\.HK$/i, "");
    var short = String(parseInt(code, 10) || code);
    var ycode = encodeURIComponent(("0000" + short).slice(-4));
    var code5 = encodeURIComponent(("00000" + short).slice(-5));
    return '<div class="search-note">SEC EDGAR 只收录向美国证券交易委员会申报的公司。港股 ' + esc(s.ticker) + ' 的业绩公告与财报以港交所披露易为准，公司发布后即可在披露易看到原文：</div>' +
      '<div class="ext-links">' +
      extLink("港交所披露易（公告搜索）", "https://www1.hkexnews.hk/search/titlesearch.xhtml?lang=zh") +
      extLink("雪球公告", "https://xueqiu.com/S/" + code5) +
      extLink("东方财富港股财报", "https://emweb.securities.eastmoney.com/PC_HKF10/FinancialAnalysis/index?type=web&code=" + code5) +
      extLink("Yahoo Finance 财务", "https://finance.yahoo.com/quote/" + ycode + ".HK/financials/") +
      "</div>";
  }
  function cnHtml(s) {
    var t = String(s.ticker || "").toUpperCase();
    var code6 = t.replace(/\.(SS|SZ|BJ)$/, "");
    var isSh = /\.SS$/.test(t) || (!/\.(SZ|BJ)$/.test(t) && /^6/.test(code6));
    var isBj = /\.BJ$/.test(t) || (!/\.(SS|SZ)$/.test(t) && /^[489]/.test(code6));
    var pfx = isSh ? "SH" : isBj ? "BJ" : "SZ";
    var exName = isSh ? "上海证券交易所" : isBj ? "北京证券交易所" : "深圳证券交易所";
    var exUrl = isSh ? "https://www.sse.com.cn/" : isBj ? "https://www.bse.cn/" : "https://www.szse.cn/";
    var encCode = encodeURIComponent(code6);
    return '<div class="search-note">SEC EDGAR 只收录向美国证券交易委员会申报的公司。' + esc(s.name || s.ticker) + ' 在' + exName + '上市，A 股法定公告与定期报告请查看中国证监会指定信息披露平台巨潮资讯网：</div>' +
      '<div class="ext-links">' +
      extLink("巨潮资讯（官方公告）", "https://www.cninfo.com.cn/new/fulltextSearch?notautosubmit=&keyWord=" + encCode) +
      extLink("东方财富 F10 财报", "https://emweb.securities.eastmoney.com/pc_hsf10/pages/index.html?type=web&code=" + pfx + encCode + "#/cwfx") +
      extLink("雪球公告", "https://xueqiu.com/S/" + pfx + encCode) +
      extLink(exName, exUrl) +
      "</div>";
  }
  function krHtml(s) {
    var isHynix = /^000660\./i.test(String(s.ticker || ""));
    return '<div class="search-note">SEC EDGAR 只收录向美国证券交易委员会申报的公司。' + esc(s.name || s.ticker) + ' 在韩国交易所上市，法定公告请查看韩国金融监督院 DART 电子披露系统' + (isHynix ? "与公司 IR" : "") + '：</div>' +
      '<div class="ext-links">' +
      (isHynix ? extLink("SK 海力士 IR", "https://www.skhynix.com/ir/UI-FR-IR01/") : "") +
      extLink("DART 电子披露", "https://dart.fss.or.kr/") +
      extLink("Yahoo Finance", "https://finance.yahoo.com/quote/" + encodeURIComponent(s.ticker) + "/") +
      extLink("TradingView", "https://www.tradingview.com/symbols/KRX-" + encodeURIComponent(String(s.ticker).split(".")[0]) + "/") +
      "</div>";
  }
  function otherHtml(s) {
    return '<div class="search-note">SEC EDGAR 只收录向美国证券交易委员会申报的公司。' + esc(s.name || s.ticker) + '（' + esc(s.ticker) + '）为非美股标的，请前往对应上市地交易所或公司投资者关系页面查看法定公告：</div>' +
      '<div class="ext-links">' +
      extLink("Yahoo Finance 财务", "https://finance.yahoo.com/quote/" + encodeURIComponent(s.ticker) + "/financials/") +
      extLink("在 SEC EDGAR 检索（如有 ADR）", "https://www.sec.gov/edgar/search/#/q=" + encodeURIComponent(String(s.ticker).split(".")[0])) +
      "</div>";
  }

  function moduleHtml(m, s) {
    if (m !== "sec") return "";
    var mk = marketOf(s);
    if (mk === "HK") return hkHtml(s);
    if (mk === "CN") return cnHtml(s);
    if (mk === "KR") return krHtml(s);
    if (mk === "OTHER") return otherHtml(s);
    return '<div class="sec-module" data-sec-ticker="' + esc(s.ticker) + '"><p class="muted small" style="margin:0">正在连接 SEC EDGAR…</p></div>';
  }

  function ensureSubThenPaint(box, ticker, cik, mySeq, force) {
    fetchSub(cik, force).then(function (st) {
      if (mySeq !== seq || !box.isConnected || box.getAttribute("data-sec-ticker") !== ticker) return;
      if (st && st.status === "fail" && !snap) {
        paint(box, ticker, cik);
        loadSnap().then(function () {
          if (mySeq === seq && box.isConnected && box.getAttribute("data-sec-ticker") === ticker) paint(box, ticker, cik);
        });
        return;
      }
      paint(box, ticker, cik);
    });
  }

  function renderModule(box, ticker) {
    // [FIX-H9] 原先仅执行 ++seq 未保存比对，快切股票存在并发竞态；保存 mySeq 并在回调校验，且 xbrl 按 cik 累积而非覆写
    // 按需加载 sec_filings.json：仅在浏览器直连 SEC EDGAR 失败时才拉取静态兜底快照
    var mySeq = ++seq;
    loadSecXbrlForTicker(ticker).then(function (info) {
      if (mySeq !== seq || !box.isConnected || box.getAttribute("data-sec-ticker") !== ticker) return;
      var cik = info.cik;
      if (!cik) {
        if (info.cikMapFailed) {
          box.innerHTML = '<div class="search-note">无法加载 SEC 代码对照表 data/sec_cik.json。</div>';
          return;
        }
        box.innerHTML = '<div class="search-note">在 SEC 官方公司代码表中没有找到 ' + esc(ticker) + ' 对应的 CIK（部分 ETF、权证或新上市证券没有独立的 SEC 申报主体）。</div>' +
          '<div class="ext-links">' + extLink("在 SEC EDGAR 搜索", "https://www.sec.gov/edgar/search/#/q=" + encodeURIComponent(ticker)) + "</div>";
        return;
      }
      if (!xbrl) xbrl = { updatedAt: null, ciks: {}, loadedCiks: {} };
      if (info.updatedAt) xbrl.updatedAt = info.updatedAt;
      xbrl.loadedCiks[cik] = true;
      if (info.company) xbrl.ciks[cik] = info.company;
      paint(box, ticker, cik);
      if (filter !== "xbrl") {
        ensureSubThenPaint(box, ticker, cik, mySeq, false);
      }
    });
  }

  function paint(box, ticker, cik) {
    var st = subs[cik];
    var h = "";
    var name = (st && st.data && st.data.name) || (snap && snap.ciks && snap.ciks[cik] && snap.ciks[cik].n) || (xbrl && xbrl.ciks && xbrl.ciks[cik] && xbrl.ciks[cik].n) || ticker;
    var badge, badgeCls;
    if (filter === "xbrl") { badge = "SEC 官方 XBRL 数据"; badgeCls = "sec-b-cache"; }
    else if (!st || st.status === "loading") { badge = "正在直连 SEC EDGAR…"; badgeCls = ""; }
    else if (st.status === "live") { badge = "实时直连 SEC EDGAR"; badgeCls = "sec-b-live"; }
    else if (st.status === "session_cache") {
      var hhmm = st.data && st.data.at ? new Date(st.data.at).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false, hour: "2-digit", minute: "2-digit" }) : "";
      badge = "SEC EDGAR 会话缓存" + (hhmm ? "（读取于 " + hhmm + "）" : "");
      badgeCls = "sec-b-cache";
    }
    else {
      // 直连失败：只有确实存在本地公告快照时才标「静态快照缓存」，否则如实标为直连失败
      var snapHas = !!(snap && snap.ciks && snap.ciks[cik]);
      if (!snapHas && SD.state && SD.state.data) {
        snapHas = (SD.state.data.stocks || []).some(function (x) { return x.secFilings && x.secFilings.cik === cik; });
      }
      if (snapHas) { badge = "静态快照缓存"; badgeCls = "sec-b-cache"; }
      else { badge = "SEC 直连失败 · 暂无本地公告快照"; badgeCls = "sec-b-cache"; }
    }
    h += '<div class="sec-head"><div class="sec-head-main"><b>' + esc(name) + '</b> <span class="muted small">CIK: ' + esc(cik) + "</span> " +
      '<span class="sec-badge ' + badgeCls + '">' + esc(badge) + "</span></div>" +
      '<div class="sec-head-actions"><button type="button" class="btn" data-sec-refresh="' + esc(cik) + '">刷新</button>' +
      '<a class="btn" href="' + esc(companyUrl(cik)) + '" target="_blank" rel="noopener noreferrer">SEC EDGAR 公司页 ↗</a></div></div>';
    if (st && (st.status === "live" || st.status === "session_cache") && st.data.at) {
      h += '<div class="muted small">公告列表读取于 ' + esc(new Date(st.data.at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })) + "（北京时间）；SEC 在收到申报后通常几分钟内更新。</div>";
      if (filter !== "xbrl" && Array.isArray(st.data.own)) {
        h += ownershipSummaryHtml(st.data.own);
      }
    }
    h += pills();
    if (filter === "xbrl") {
      h += xbrlHtml(cik);
    } else if (!st || st.status === "loading") {
      h += '<p class="muted small" style="margin:0">正在从 SEC EDGAR 读取最新公告…</p>';
    } else if (st.status === "live" || st.status === "session_cache") {
      h += filingsHtml(cik, st.data.rows, filter, st.data.own);
    } else {
      var sn = snap && snap.ciks && snap.ciks[cik];
      var emb = null;
      if (!sn && SD.state && SD.state.data) {
        emb = (SD.state.data.stocks || []).filter(function (x) { return x.secFilings && x.secFilings.cik === cik; })[0] || null;
        if (emb) sn = { n: emb.secFilings.name, f: emb.secFilings.filings, embedded: true };
      }
      var snAt = (snap && snap.updatedAt) || (emb && emb.secFilings && emb.secFilings.updatedAt) || (SD.state && SD.state.data && SD.state.data.updatedAt) || "";
      if (filter === "insider" || filter === "ownership") {
        h += '<div class="search-note">浏览器暂时无法直连 SEC EDGAR（' + esc(st.error || "网络错误") + "）。静态每日快照仅归档财报与重大事件（10-K/10-Q/8-K 等），内部人交易（Form 4）与大股东披露（SC 13D/13G）需直连 SEC EDGAR 查看，可点击「刷新」重试或前往 SEC 官网。</div>";
      } else {
        h += '<div class="search-note">浏览器暂时无法直连 SEC EDGAR（' + esc(st.error || "网络错误") + "）。" +
          (sn ? "以下为 GitHub 每日自动保存的 SEC 公告快照" + (snAt ? "（" + esc(String(snAt).slice(0, 10)) + "）" : "") + "。" : "可点击下方链接直接在 SEC 官网查看该公司的全部公告。") + "</div>";
        if (sn) h += filingsHtml(cik, sn.f || [], filter, []);
      }
      h += '<div class="ext-links">' + extLink("SEC EDGAR 公司页面", companyUrl(cik)) + "</div>";
    }
    box.innerHTML = h;
  }

  var prevModule = H.moduleHtml;
  H.moduleHtml = function (m, s) {
    if (m === "sec") return moduleHtml(m, s);
    return prevModule ? prevModule(m, s) : "";
  };

  var prevAfter = H.afterRender;
  H.afterRender = function (s, info) {
    if (prevAfter) prevAfter(s, info);
    var boxes = document.querySelectorAll(".sec-module[data-sec-ticker]");
    for (var i = 0; i < boxes.length; i++) renderModule(boxes[i], boxes[i].getAttribute("data-sec-ticker"));
  };

  document.addEventListener("click", function (e) {
    var t = e.target.closest && e.target.closest("[data-sec-filter],[data-sec-refresh]");
    if (!t) return;
    var box = t.closest(".sec-module");
    if (!box) return;
    var ticker = box.getAttribute("data-sec-ticker");
    var cik = lookupCik(ticker);
    if (t.hasAttribute("data-sec-filter")) {
      filter = t.getAttribute("data-sec-filter");
      if (cik) {
        var mySeq = ++seq;
        paint(box, ticker, cik);
        if (filter !== "xbrl" && (!subs[cik] || subs[cik].status !== "live")) {
          ensureSubThenPaint(box, ticker, cik, mySeq, false);
        }
      }
      return;
    }
    if (cik) {
      var mySeq2 = ++seq;
      subs[cik] = null;
      try { sessionStorage.removeItem("sec.sub." + cik); } catch (err) {}
      paint(box, ticker, cik);
      ensureSubThenPaint(box, ticker, cik, mySeq2, true);
    }
  });

  window.StockSecXbrl.compactSub = compactSub;
  window.StockSecXbrl.summarizeOwnership = summarizeOwnership;
  window.StockSecXbrl.docUrl = docUrl;
  window.StockSecXbrl.computeXbrlMetrics = computeXbrlMetrics;
  window.StockSecXbrl.renderXbrlTrendSvg = renderXbrlTrendSvg;
})();
