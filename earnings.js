/* 财报档案 · 分公司卡片（替换「财报分析」模块内容，模块 id 仍为 analysis，已保存的拖拽布局不受影响）。
 *  - 追踪的 5 只股票：data/earnings_archive.json（由 scripts/build_earnings_archive.py 根据 stocks.json、SEC 公告与 SEC XBRL 生成）
 *  - 搜索打开的美股：浏览器直连 SEC EDGAR submissions（允许跨域）+ SEC XBRL 分片（data/sec_xbrl_shards/）动态生成卡片
 *  - 搜索打开的港股：港交所披露易中英文公告入口卡片
 *  - 点击卡片打开详情弹窗：Tab 1 中文翻译与完整明细 / Tab 2 英文原件留存
 */
(function () {
  "use strict";
  var SD = window.StockDash;
  if (!SD) return;
  var esc = SD.esc;
  var H = window.StockDashHooks = window.StockDashHooks || {};

  var archive = null, archiveLoading = null;
  // [FIX-H9] 原先 xbrl 单变量在每次 loadSecFor 返回时整包覆盖，快切两只美股会导致前一只丢失 XBRL 数据；改为按 cik 累积缓存
  var xbrl = { updatedAt: null, ciks: {} };
  var subs = {};            // cik -> {status, data, error}
  var ui = { scope: "current", type: "all", company: null };
  var dynReports = {};      // ticker -> reports[]
  var dynLoading = {};      // ticker -> boolean（防止重复并发拉取）
  var modal = null, modalState = null, lastFocus = null;

  var TYPE_OPTS = [["all", "全部"], ["quarterly", "季报"], ["annual", "年报"], ["earnings_release", "业绩快报"]];
  var CAT_ZH = { quarterly: "季报", annual: "年报", earnings_release: "业绩快报" };
  var FORM_ZH = {
    "10-K": "年度报告", "10-K/A": "年度报告（修订）", "10-KT": "过渡期年度报告", "10-Q": "季度报告", "10-Q/A": "季度报告（修订）", "10-QT": "过渡期季度报告",
    "8-K": "重大事件报告", "8-K/A": "重大事件报告（修订）", "20-F": "外国公司年度报告", "20-F/A": "外国公司年度报告（修订）",
    "6-K": "外国公司报告", "6-K/A": "外国公司报告（修订）", "40-F": "加拿大公司年度报告", "40-F/A": "加拿大公司年度报告（修订）"
  };
  var ITEMS = {
    "1.01": "签订重大协议", "1.02": "终止重大协议", "1.03": "破产或接管", "1.05": "重大网络安全事件",
    "2.01": "完成资产收购或处置", "2.02": "业绩与财务状况公告", "2.03": "新增重大债务", "2.04": "债务加速到期",
    "2.05": "重组费用", "2.06": "重大资产减值", "3.01": "退市或上市规则通知", "3.02": "未登记股权出售", "3.03": "股东权利变更",
    "4.01": "更换会计师", "4.02": "此前财报不再可靠", "5.01": "控制权变更", "5.02": "董事或高管变动", "5.03": "章程或财年变更",
    "5.07": "股东投票结果", "7.01": "公平披露（FD）", "8.01": "其他重大事件", "9.01": "财务报表与附件"
  };
  var ITEMS_EN = {
    "1.01": "Entry into a Material Definitive Agreement", "2.02": "Results of Operations and Financial Condition", "2.03": "Creation of a Direct Financial Obligation",
    "5.02": "Departure/Election of Directors or Officers", "5.07": "Submission of Matters to a Vote of Security Holders", "7.01": "Regulation FD Disclosure",
    "8.01": "Other Events", "9.01": "Financial Statements and Exhibits"
  };
  var CUR_ZH = { USD: "美元", EUR: "欧元", CNY: "人民币", TWD: "新台币", JPY: "日元", GBP: "英镑", HKD: "港元", KRW: "韩元", CAD: "加元", BRL: "巴西雷亚尔", INR: "印度卢比" };

  function getJson(url) {
    if (SD && typeof SD.fetchJson === "function") return SD.fetchJson(url);
    return fetch(url, { cache: "no-cache" }).then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); });
  }
  function loadArchive() {
    if (archive) return Promise.resolve(archive);
    // [FIX-H9] 原先失败时把 {companies:[], failed:true} 永久写入 archive 导致整次会话无法重试；失败时仅清除 in-flight Promise
    if (!archiveLoading) archiveLoading = getJson("data/earnings_archive.json").then(function (d) { archive = d; return d; }, function () { archiveLoading = null; return { companies: [], failed: true }; });
    return archiveLoading;
  }
  // XBRL 与 CIK 通过 sec.js 提供的 window.loadSecXbrlForTicker 按需加载：
  // 默认追踪美股只读 data/sec_xbrl_core.json；搜索打开的其他美股只下载对应首字母的一个分片。
  function loadSecFor(ticker) {
    if (typeof window.loadSecXbrlForTicker === "function") return window.loadSecXbrlForTicker(ticker);
    return Promise.resolve({ ticker: ticker, cik: null, company: null });
  }

  function safeUrl(u) { return SD.safeUrl ? SD.safeUrl(u) : (/^https?:\/\//i.test(u || "") ? u : "#"); }
  function translateUrl(u) {
    if (SD.translateUrl) return SD.translateUrl(u, "en");
    var s = safeUrl(u);
    return s === "#" ? "#" : "https://translate.google.com/translate?sl=en&tl=zh-CN&u=" + encodeURIComponent(s);
  }
  function companyOf(sym) {
    if (!archive) return null;
    for (var i = 0; i < archive.companies.length; i++) if (archive.companies[i].symbol === sym) return archive.companies[i];
    return null;
  }
  function marketOf(s) {
    if (s.market) return s.market;
    if (/\.KS$|\.KQ$/i.test(s.ticker)) return "KR";
    if (/\.HK$/i.test(s.ticker)) return "HK";
    if (/\.(SS|SZ|BJ)$/i.test(s.ticker)) return "CN";
    if (/\.(T|TW|L)$/i.test(s.ticker)) return "OTHER";
    return "US";
  }

  // ------------------------------------------------------------ money formatting
  function bigZh(v, cur) {
    if (typeof v !== "number" || !isFinite(v)) return "—";
    var a = Math.abs(v), sign = v < 0 ? "−" : "", unit = CUR_ZH[cur] || cur || "";
    if (a >= 1e12) return sign + (a / 1e12).toFixed(2) + " 万亿" + unit;
    if (a >= 1e8) return sign + (a / 1e8).toFixed(a >= 1e10 ? 0 : 1) + " 亿" + unit;
    if (a >= 1e4) return sign + (a / 1e4).toFixed(0) + " 万" + unit;
    return sign + a.toFixed(0) + " " + unit;
  }
  function bigEn(v, cur) {
    if (typeof v !== "number" || !isFinite(v)) return "—";
    var a = Math.abs(v), sign = v < 0 ? "-" : "", p = cur === "USD" ? "$" : "";
    var tail = cur === "USD" ? "" : " " + (cur || "");
    if (a >= 1e9) return sign + p + (a / 1e9).toFixed(2) + " billion" + tail;
    if (a >= 1e6) return sign + p + (a / 1e6).toFixed(1) + " million" + tail;
    return sign + p + a.toLocaleString("en-US") + tail;
  }
  function epsFmt(v) {
    if (typeof v !== "number" || !isFinite(v)) return "—";
    return (v < 0 ? "−" : "") + Math.abs(v).toFixed(2);
  }
  function pctOf(a, b) {
    if (typeof a !== "number" || typeof b !== "number" || !b) return null;
    return (a - b) / Math.abs(b) * 100;
  }
  function pctStr(p) {
    if (p === null) return "—";
    return (p > 0 ? "+" : p < 0 ? "−" : "") + Math.abs(p).toFixed(1) + "%";
  }

  // ------------------------------------------------------------ module shell
  function moduleHtml(s) {
    return '<div class="earn" data-earn-ticker="' + esc(s.ticker) + '" data-earn-market="' + esc(marketOf(s)) + '"' +
      (s.dynamic ? ' data-earn-dynamic="1"' : "") + ' data-earn-name="' + esc(s.name || s.ticker) + '"' +
      (s.nameEn ? ' data-earn-nameen="' + esc(s.nameEn) + '"' : "") +
      '><p class="muted small" style="margin:0">正在加载财报档案…</p></div>';
  }

  function scopeBar(s, isTracked) {
    var cur = ui.scope === "current";
    return '<div class="earn-bar">' +
      '<div class="filters earn-scope" role="group" aria-label="公司分类">' +
      '<button type="button" data-earn-scope="current" aria-pressed="' + cur + '">当前公司' + (s ? " · " + esc(s.name || s.ticker) : "") + "</button>" +
      '<button type="button" data-earn-scope="all" aria-pressed="' + (!cur) + '">全部公司分类</button></div>' +
      '<div class="filters earn-types" role="group" aria-label="财报类型">' + TYPE_OPTS.map(function (o) {
        return '<button type="button" data-earn-type="' + o[0] + '" aria-pressed="' + (ui.type === o[0]) + '">' + o[1] + "</button>";
      }).join("") + "</div></div>";
  }

  function companyPills() {
    if (!archive) return "";
    return '<div class="filters earn-companies" role="group" aria-label="跳转到公司">' +
      '<button type="button" data-earn-company="" aria-pressed="' + (!ui.company) + '">全部 ' + archive.companies.length + ' 家</button>' +
      archive.companies.map(function (c) {
        return '<button type="button" data-earn-company="' + esc(c.symbol) + '" aria-pressed="' + (ui.company === c.symbol) + '">' + esc(c.companyZh) + " " + esc(c.symbol.replace(".KS", "")) + "</button>";
      }).join("") + "</div>";
  }

  function filterType(list) {
    return list.filter(function (r) { return ui.type === "all" || r.category === ui.type; });
  }

  function cardHtml(r, showCompany) {
    var chips = (r.coreMetrics || []).slice(0, 3).map(function (m) {
      return '<span class="earn-chip"><span class="k">' + esc(m.label) + '</span><span class="v">' + esc(m.value) + "</span>" + (m.sub ? '<span class="s">' + esc(m.sub) + "</span>" : "") + "</span>";
    }).join("");
    var lang = r.originalEn && r.originalEn.originalLanguage === "en"
      ? "中文翻译 · 保留英文原件"
      : (r.summaryMode === "f10_zh" ? "中文 · 东方财富 F10" : "中文");
    return '<button type="button" class="earn-card cat-' + esc(r.category) + '" data-earn-open="' + esc(r.id) + '" data-earn-sym="' + esc(r.symbol) + '">' +
      '<span class="earn-top"><span class="earn-badge">' + esc(r.formLabel || CAT_ZH[r.category]) + '</span><span class="earn-period">' + esc(r.period) + "</span>" +
      (showCompany ? '<span class="earn-co">' + esc(r.companyZh) + "</span>" : "") +
      '<span class="earn-date">' + (r.filingDate ? (r.summaryMode === "f10_zh" ? "报告期 " : "提交 ") + esc(r.filingDate) : "") + "</span></span>" +
      (chips ? '<span class="earn-chips">' + chips + "</span>" : "") +
      '<span class="earn-headline">' + esc(r.headlineZh || "") + "</span>" +
      '<span class="earn-bottom"><span class="earn-lang">' + lang + '</span><span class="earn-more">查看详情 →</span></span>' +
      "</button>";
  }

  function linkCard(title, desc, links, badge) {
    return '<div class="earn-card earn-linkcard"><span class="earn-top"><span class="earn-badge">' + esc(badge || "公告入口") + '</span><span class="earn-period">' + esc(title) + "</span></span>" +
      '<span class="earn-headline">' + esc(desc) + "</span>" +
      '<span class="ext-links">' + links.map(function (l) { return '<a class="ext-link" href="' + esc(safeUrl(l[1])) + '" target="_blank" rel="noopener noreferrer">' + esc(l[0]) + " ↗</a>"; }).join("") + "</span></div>";
  }

  function hkOfficialLinks(ticker) {
    var code = String(ticker || "").replace(/\.HK$/i, "");
    var short = String(parseInt(code, 10) || code);
    var code5 = encodeURIComponent(("00000" + short).slice(-5));
    return [
      ["披露易中文公告", "https://www1.hkexnews.hk/search/titlesearch.xhtml?lang=zh"],
      ["东方财富港股 F10", "https://emweb.securities.eastmoney.com/PC_HKF10/FinancialAnalysis/index?type=web&code=" + code5],
      ["雪球公告", "https://xueqiu.com/S/" + code5]
    ];
  }

  function cnOfficialLinks(ticker) {
    var t = String(ticker || "").toUpperCase();
    var code6 = t.replace(/\.(SS|SZ|BJ)$/, "");
    var isSh = /\.SS$/.test(t) || (!/\.(SZ|BJ)$/.test(t) && /^6/.test(code6));
    var isBj = /\.BJ$/.test(t) || (!/\.(SS|SZ)$/.test(t) && /^[489]/.test(code6));
    var pfx = isSh ? "SH" : isBj ? "BJ" : "SZ";
    var exName = isSh ? "上海证券交易所" : isBj ? "北京证券交易所" : "深圳证券交易所";
    var exUrl = isSh ? "https://www.sse.com.cn/" : isBj ? "https://www.bse.cn/" : "https://www.szse.cn/";
    var encCode = encodeURIComponent(code6);
    return [
      ["巨潮资讯（官方公告）", "https://www.cninfo.com.cn/new/fulltextSearch?notautosubmit=&keyWord=" + encCode],
      ["东方财富 F10 财报", "https://emweb.securities.eastmoney.com/pc_hsf10/pages/index.html?type=web&code=" + pfx + encCode + "#/cwfx"],
      [exName, exUrl]
    ];
  }

  function hkCards(s) {
    var code = String(s.ticker || "").replace(/\.HK$/i, "");
    var short = String(parseInt(code, 10) || code);
    var code5 = ("00000" + short).slice(-5);
    return '<div class="earn-grid">' +
      linkCard("港交所披露易 · 中文公告", (s.name || s.ticker) + " 的业绩公告、中期报告与年报以披露易为准，公司发布后即可查看中文原文。", [
        ["披露易中文公告搜索", "https://www1.hkexnews.hk/search/titlesearch.xhtml?lang=zh"],
        ["披露易英文公告搜索", "https://www1.hkexnews.hk/search/titlesearch.xhtml?lang=en"]
      ], "港股公告") +
      linkCard("财务数据与公告汇总", "第三方平台整理的港股财务报表与公告列表，便于对照阅读。", [
        ["雪球公告", "https://xueqiu.com/S/" + encodeURIComponent(code5)],
        ["东方财富港股财报", "https://emweb.securities.eastmoney.com/PC_HKF10/FinancialAnalysis/index?type=web&code=" + encodeURIComponent(code5)]
      ], "参考") + "</div>";
  }

  function cnCards(s) {
    var t = String(s.ticker || "").toUpperCase();
    var code6 = t.replace(/\.(SS|SZ|BJ)$/, "");
    var isSh = /\.SS$/.test(t) || (!/\.(SZ|BJ)$/.test(t) && /^6/.test(code6));
    var isBj = /\.BJ$/.test(t) || (!/\.(SS|SZ)$/.test(t) && /^[489]/.test(code6));
    var pfx = isSh ? "SH" : isBj ? "BJ" : "SZ";
    var exName = isSh ? "上海证券交易所" : isBj ? "北京证券交易所" : "深圳证券交易所";
    var exUrl = isSh ? "https://www.sse.com.cn/" : isBj ? "https://www.bse.cn/" : "https://www.szse.cn/";
    var encCode = encodeURIComponent(code6);
    return '<div class="earn-grid">' +
      linkCard("巨潮资讯 · A 股法定定期报告", (s.name || s.ticker) + " 在" + exName + "上市，一季报、半年报、三季报与年报原文以中国证监会指定信息披露平台巨潮资讯网为准。", [
        ["巨潮资讯（官方公告）", "https://www.cninfo.com.cn/new/fulltextSearch?notautosubmit=&keyWord=" + encCode],
        [exName, exUrl]
      ], "A股公告") +
      linkCard("财务报表与指标汇总", "查看逐季利润表、资产负债表、现金流量表及关键财务指标。", [
        ["东方财富 F10 财报", "https://emweb.securities.eastmoney.com/pc_hsf10/pages/index.html?type=web&code=" + pfx + encCode + "#/cwfx"],
        ["雪球财务与公告", "https://xueqiu.com/S/" + pfx + encCode]
      ], "参考") + "</div>";
  }

  function buildCnHkReports(ticker, name, market, finData) {
    var mk = String(market || "").toUpperCase();
    var periods = (finData && Array.isArray(finData.periods) ? finData.periods : []).slice(0, 8);
    if (!periods.length) return [];
    var divInfo = finData && finData.divInfo ? finData.divInfo : null;
    var links = mk === "HK" ? hkOfficialLinks(ticker) : cnOfficialLinks(ticker);
    var isHk = mk === "HK";
    return periods.map(function (p, idx) {
      var cur = p.cur || "CNY";
      var cat = p.isAnnual ? "annual" : "quarterly";
      var lbl = String(p.label || p.date || "");
      var formLabel;
      if (isHk) {
        formLabel = p.isAnnual ? "港股年报" : (/中报|半年/.test(lbl) ? "港股中报" : "港股季报");
      } else {
        formLabel = p.isAnnual ? "A股年报" : (/三季/.test(lbl) ? "A股三季报" : (/中报|半年/.test(lbl) ? "A股中报" : "A股一季报"));
      }
      var hasRev = typeof p.rev === "number" && isFinite(p.rev);
      var hasNi = typeof p.ni === "number" && isFinite(p.ni);
      var hasRevYoY = typeof p.revYoY === "number" && isFinite(p.revYoY);
      var hasNiYoY = typeof p.niYoY === "number" && isFinite(p.niYoY);
      var hasGm = !p.isFin && typeof p.gm === "number" && isFinite(p.gm);
      var hasNm = typeof p.nm === "number" && isFinite(p.nm);
      var hasRoe = typeof p.roe === "number" && isFinite(p.roe);
      var hasEps = typeof p.eps === "number" && isFinite(p.eps);
      var hasOcf = typeof p.ocf === "number" && isFinite(p.ocf);
      var hasCapex = typeof p.capex === "number" && isFinite(p.capex);
      var hasFcf = typeof p.fcf === "number" && isFinite(p.fcf);
      var hasDta = typeof p.dta === "number" && isFinite(p.dta);

      var chips = [];
      if (hasRev) chips.push({ label: "营业收入", value: bigZh(p.rev, cur), sub: hasRevYoY ? "同比 " + pctStr(p.revYoY) : null });
      if (hasNi) chips.push({ label: "归母净利润", value: bigZh(p.ni, cur), sub: hasNiYoY ? "同比 " + pctStr(p.niYoY) : null });
      if (hasGm) {
        chips.push({ label: "毛利率", value: p.gm.toFixed(1) + "%", sub: hasNm ? "净利 " + p.nm.toFixed(1) + "%" : null });
      } else if (hasNm) {
        chips.push({ label: "净利率", value: p.nm.toFixed(1) + "%", sub: hasRoe ? "ROE " + p.roe.toFixed(1) + "%" : null });
      } else if (hasEps) {
        chips.push({ label: "基本 EPS", value: epsFmt(p.eps) + " 元" });
      }

      var hlParts = [];
      if (hasRev) hlParts.push("营收 " + bigZh(p.rev, cur) + (hasRevYoY ? "（同比 " + pctStr(p.revYoY) + "）" : ""));
      if (hasNi) hlParts.push("归母净利 " + bigZh(p.ni, cur) + (hasNiYoY ? "（同比 " + pctStr(p.niYoY) + "）" : ""));
      if (hasFcf) hlParts.push("FCF " + bigZh(p.fcf, cur));
      else if (hasOcf) hlParts.push("OCF " + bigZh(p.ocf, cur));
      if (idx === 0 && divInfo && divInfo.profile) hlParts.push("最新分红：" + divInfo.profile);
      var headline = (p.date ? "截至 " + p.date + "：" : "") + (hlParts.join("，") || "东方财富 F10 财务定期报告") + "。";

      var table = [
        { label: "报告期", value: lbl + (p.date && lbl.indexOf(p.date) < 0 ? "（" + p.date + "）" : "") }
      ];
      if (hasRev) table.push({ label: "营业收入", value: bigZh(p.rev, cur) + (hasRevYoY ? "（同比 " + pctStr(p.revYoY) + "）" : "") });
      if (hasNi) table.push({ label: "归母净利润", value: bigZh(p.ni, cur) + (hasNiYoY ? "（同比 " + pctStr(p.niYoY) + "）" : "") });
      if (hasGm) table.push({ label: "销售毛利率", value: p.gm.toFixed(2) + "%" });
      if (hasNm) table.push({ label: "销售净利率", value: p.nm.toFixed(2) + "%" });
      if (hasRoe) table.push({ label: "净资产收益率（ROE）", value: p.roe.toFixed(2) + "%" });
      if (hasEps) table.push({ label: "基本每股收益（EPS）", value: epsFmt(p.eps) + " " + (CUR_ZH[cur] || cur) });
      if (hasOcf) table.push({ label: "经营活动现金流（OCF）", value: bigZh(p.ocf, cur) });
      if (hasCapex) table.push({ label: "资本开支（CapEx）" + (p.capexPartial ? "（仅含无形/其他，未单列固定资产）" : ""), value: bigZh(p.capex, cur) });
      if (hasFcf) table.push({ label: "自由现金流（FCF = OCF − CapEx）", value: bigZh(p.fcf, cur) });
      if (hasDta) table.push({ label: "资产负债率", value: p.dta.toFixed(2) + "%" });
      if (isHk && typeof p.dpsHkd === "number" && isFinite(p.dpsHkd)) {
        table.push({ label: "每股派息（港币）", value: "HK$" + p.dpsHkd.toFixed(3) + (typeof p.divRate === "number" && isFinite(p.divRate) ? "（股息率 " + p.divRate.toFixed(2) + "%）" : "") });
      }
      if (idx === 0 && divInfo && divInfo.fullProfile) {
        table.push({ label: "最新分红方案", value: divInfo.fullProfile + (divInfo.exDate ? "（除权除息日 " + divInfo.exDate + "）" : "") });
      }

      var highlights = [];
      if (hasRev) highlights.push("营业收入 " + bigZh(p.rev, cur) + (hasRevYoY ? "，同比 " + pctStr(p.revYoY) : "") + "。");
      if (hasNi) highlights.push("归母净利润 " + bigZh(p.ni, cur) + (hasNiYoY ? "，同比 " + pctStr(p.niYoY) : "") + (hasEps ? "，基本 EPS " + epsFmt(p.eps) + " 元" : "") + "。");
      if (hasOcf) {
        highlights.push("经营现金流 " + bigZh(p.ocf, cur) + (hasFcf ? "，自由现金流 " + bigZh(p.fcf, cur) : (p.capexPartial ? "（该期港股现金流未单列购建固定资产，已屏蔽不完整 FCF）" : "")) + "。");
      }
      if (p.isFin) highlights.push("金融/银行类机构口径不适用传统工业毛利率，已自动展示净利率与 ROE。");

      var note = isHk
        ? "数据来自东方财富港股 F10（按报告期汇率统一折算为人民币 CNY 便于横向对比，每股派息为港元 HKD）；法定全文以港交所披露易公告为准。"
        : "数据来自东方财富 A 股 F10（企业会计准则，人民币 CNY）；法定全文以中国证监会指定披露平台巨潮资讯网为准。";

      return {
        id: "cnhk-" + ticker + "-" + (p.date || idx) + "-" + cat,
        symbol: ticker,
        companyZh: name || ticker,
        companyEn: ticker,
        category: cat,
        form: formLabel,
        formLabel: formLabel,
        period: lbl,
        filingDate: p.date || "",
        periodEnd: p.date || "",
        coreMetrics: chips,
        headlineZh: headline,
        summaryMode: "f10_zh",
        dynamic: true,
        detailZh: {
          summary: (name || ticker) + "（" + ticker + "）" + lbl + "财务核心指标摘要（东方财富 F10 真实披露数据）。",
          highlights: highlights,
          segments: [],
          segmentsTitle: "",
          guidanceOrOutlook: [],
          risks: [],
          financialTable: table,
          note: note
        },
        originalEn: {
          title: (name || ticker) + " " + lbl,
          form: formLabel,
          filingDate: p.date || "",
          periodEnd: p.date || "",
          sourceLabel: isHk ? "东方财富港股 F10 / 港交所披露易" : "东方财富 A 股 F10 / 巨潮资讯",
          originalUrl: links[0][1],
          officialLinks: links,
          originalLanguage: "zh"
        }
      };
    });
  }

  function ensureCnHkDynamic(ticker, name, market, box) {
    if (dynLoading[ticker]) return;
    if (!window.StockDashHooks || typeof window.StockDashHooks.getOrLoadCnHkFin !== "function") {
      dynReports[ticker] = { error: "", isCnHk: true, noLoader: true, length: 0 };
      if (box && box.isConnected) paint(box);
      return;
    }
    dynLoading[ticker] = true;
    window.StockDashHooks.getOrLoadCnHkFin({ ticker: ticker, market: market }).then(function (entry) {
      dynLoading[ticker] = false;
      if (entry && entry.status === "ready" && Array.isArray(entry.periods) && entry.periods.length) {
        dynReports[ticker] = buildCnHkReports(ticker, name, market, entry);
      } else {
        dynReports[ticker] = {
          error: (entry && entry.error) || "暂未获取到东方财富 F10 多期财报数据，请通过下方官方公告入口查看。",
          retryable: true,
          isCnHk: true,
          length: 0
        };
      }
      refreshAll();
    }, function (err) {
      dynLoading[ticker] = false;
      dynReports[ticker] = {
        error: "拉取东方财富 F10 财报失败（" + ((err && err.message) || "网络异常") + "），可重试或通过下方官方入口查看。",
        retryable: true,
        isCnHk: true,
        length: 0
      };
      refreshAll();
    });
  }

  function cnHkSectionHtml(s, reps) {
    var linksHtml = s.market === "HK" ? hkCards(s) : cnCards(s);
    if (!reps) {
      return '<p class="muted small">正在加载 ' + esc(s.name || s.ticker) + ' 的东方财富 F10 多期财报卡片…</p>' + linksHtml;
    }
    if (reps.noLoader) return linksHtml;
    if (reps.error) {
      return '<div class="search-note">' + esc(reps.error) + "</div>" +
        (reps.retryable ? '<div class="ext-links" style="margin-bottom:10px"><button type="button" class="btn" data-earn-retry="' + esc(s.ticker) + '">重试加载 F10 财报</button></div>' : "") +
        linksHtml;
    }
    var list = filterType(reps);
    var h = '<div class="search-note">' + (s.market === "HK" ? "港股" : "A 股") + '原生业绩卡：自动读取东方财富 F10 多期定期报告（点击卡片查看完整利润、现金流、盈利能力与分红明细）。</div>';
    h += list.length ? '<div class="earn-grid">' + list.map(function (r) { return cardHtml(r, false); }).join("") + "</div>" : '<p class="muted small">当前筛选类型下暂无定期报告（可切回「全部」查看全部报告期）。</p>';
    h += '<div class="subhead"><div class="h">法定公告与外部查证入口</div></div>' + linksHtml;
    return h;
  }

  function groupHtml(c, reports) {
    var list = filterType(reports);
    var counts = { quarterly: 0, annual: 0, earnings_release: 0 };
    reports.forEach(function (r) { counts[r.category] = (counts[r.category] || 0) + 1; });
    return '<section class="earn-group" data-earn-group="' + esc(c.symbol) + '"><header class="earn-group-head"><h3>' + esc(c.companyZh) + ' <span class="t">' + esc(c.symbol) + "</span></h3>" +
      '<span class="muted small">季报 ' + counts.quarterly + " · 年报 " + counts.annual + " · 业绩快报 " + counts.earnings_release + "</span></header>" +
      (list.length ? '<div class="earn-grid">' + list.map(function (r) { return cardHtml(r, false); }).join("") + "</div>" : '<p class="muted small">该类型下暂无财报。</p>') +
      "</section>";
  }

  function paint(box) {
    var ticker = box.getAttribute("data-earn-ticker");
    var mk = box.getAttribute("data-earn-market");
    var dyn = box.getAttribute("data-earn-dynamic") === "1";
    var name = box.getAttribute("data-earn-name");
    var s = { ticker: ticker, name: name, market: mk };
    var tracked = companyOf(ticker);
    var h = (archive && archive.stale ? '<div class="stale-banner">数据截至 ' + esc(archive.dataAsOf || (archive.updatedAt || "").slice(0, 10) || "—") + '，本次自动更新失败，当前展示为历史缓存' + (archive.lastError ? "（" + esc(archive.lastError) + "）" : "") + "。</div>" : "") + scopeBar(s, !!tracked);
    if (ui.scope === "all") {
      h += companyPills();
      if (!tracked && (mk === "US" || mk === "HK" || mk === "CN")) {
        var dr = dynReports[ticker];
        h += '<section class="earn-group" data-earn-group="' + esc(ticker) + '"><header class="earn-group-head"><h3>' + esc(name) + ' <span class="t">' + esc(ticker) + '</span> <span class="mk mk-search">' + (dyn ? "搜索结果" : "实时直连") + '</span></h3></header>' +
          (mk === "US"
            ? (dr ? dynListHtml(dr, ticker) : '<p class="muted small">正在从 SEC EDGAR 读取…</p>')
            : cnHkSectionHtml(s, dr)) + "</section>";
      }
      if (!archive || archive.failed) h += '<p class="muted">财报档案 data/earnings_archive.json 加载失败。</p>';
      else archive.companies.forEach(function (c) { if (!ui.company || ui.company === c.symbol) h += groupHtml(c, c.reports); });
      h += '<p class="note">美股财报数字直接取自 <a href="https://www.sec.gov/edgar/searchedgar/companysearch" target="_blank" rel="noopener noreferrer">SEC EDGAR 官方 XBRL ↗</a> 与申报公告；SK 海力士数字取自 <a href="https://news.skhynix.com/en/" target="_blank" rel="noopener noreferrer">SK hynix Newsroom ↗</a>；港股与 A 股多期业绩卡取自东方财富 F10；点击卡片查看完整明细。</p>';
      box.innerHTML = h;
      if (!tracked && mk === "US" && !dynReports[ticker]) ensureDynamic(ticker, name, box);
      else if (!tracked && (mk === "HK" || mk === "CN") && !dynReports[ticker]) ensureCnHkDynamic(ticker, name, mk, box);
      return;
    }
    if (tracked) {
      var list = filterType(tracked.reports);
      h += list.length ? '<div class="earn-grid">' + list.map(function (r) { return cardHtml(r, false); }).join("") + "</div>" : '<p class="muted">该类型下暂无财报。</p>';
      h += '<p class="note">卡片只展示核心指标；点击卡片查看中文摘要、财务表格与英文原文摘录（附官网原件链接）。' +
        (tracked.market === "KR" ? "SK 海力士在韩国上市，英文原件为公司官方英文新闻中心发布的业绩新闻稿。" : "英文原件为 SEC EDGAR 上的 10-Q / 10-K / 8-K 附件原文。") + "</p>";
      box.innerHTML = h;
      return;
    }
    if (mk === "HK" || mk === "CN") {
      var cnHkReps = dynReports[ticker];
      h += cnHkSectionHtml(s, cnHkReps);
      box.innerHTML = h;
      if (!cnHkReps) ensureCnHkDynamic(ticker, name, mk, box);
      return;
    }
    if (mk === "KR") {
      h += '<div class="earn-grid">' + linkCard("韩国公司公告", "该公司在韩国上市，法定公告请查看 DART 电子披露系统。", [["DART 电子披露", "https://dart.fss.or.kr/"]], "公告入口") + "</div>";
      box.innerHTML = h;
      return;
    }
    if (mk === "OTHER") {
      h += '<div class="earn-grid">' + linkCard("非美股财务与公告", (s.name || s.ticker) + " 为非美股标的，请前往上市地交易所或 Yahoo Finance 查看财报。", [["Yahoo Finance 财务", "https://finance.yahoo.com/quote/" + encodeURIComponent(s.ticker) + "/financials/"]], "公告入口") + "</div>";
      box.innerHTML = h;
      return;
    }
    // searched US stock
    var reps = dynReports[ticker];
    if (!reps) {
      h += '<p class="muted small">正在从 SEC EDGAR 读取 ' + esc(ticker) + " 的财报公告…</p>";
      box.innerHTML = h;
      ensureDynamic(ticker, name, box);
      return;
    }
    h += dynListHtml(reps, ticker);
    box.innerHTML = h;
  }

  function dynListHtml(reps, ticker) {
    if (reps.error) {
      // [FIX-H9] 失败卡片补充「重试」按钮，允许用户清除失败态重新拉取
      return '<div class="search-note">' + esc(reps.error) + "</div>" +
        '<div class="ext-links">' +
        (reps.retryable ? '<button type="button" class="btn" data-earn-retry="' + esc(ticker || "") + '">重试加载</button>' : "") +
        (reps.cik ? '<a class="ext-link" href="https://www.sec.gov/edgar/browse/?CIK=' + esc(reps.cik) + '" target="_blank" rel="noopener noreferrer">SEC EDGAR 公司页面 ↗</a>' : "") +
        "</div>";
    }
    var list = filterType(reps);
    var h = '<div class="search-note">搜索打开的美股：卡片由浏览器实时读取的 SEC EDGAR 公告与 SEC 官方 XBRL 财务数据自动生成，表格科目与公告类型已译为中文；完整英文原文可在详情中一键网页翻译。</div>';
    h += list.length ? '<div class="earn-grid">' + list.map(function (r) { return cardHtml(r, false); }).join("") + "</div>" : '<p class="muted">该类型下暂无 SEC 财报公告。</p>';
    h += '<p class="note">公告列表来自 SEC EDGAR（公司提交后几分钟内可见）；财务数字来自 SEC 官方 XBRL' + (xbrl && xbrl.updatedAt ? "（更新于 " + esc(String(xbrl.updatedAt).slice(0, 10)) + "）" : "") + "。</p>";
    return h;
  }

  function refreshAll() {
    var boxes = document.querySelectorAll(".earn[data-earn-ticker]");
    for (var i = 0; i < boxes.length; i++) paint(boxes[i]);
  }

  // ------------------------------------------------------------ dynamic reports for searched US stocks
  function ensureDynamic(ticker, name, box) {
    if (dynLoading[ticker]) return;
    dynLoading[ticker] = true;
    loadSecFor(ticker).then(function (info) {
      var cik = info.cik;
      // [FIX-H9] 累积写入 xbrl.ciks[cik] 且把 company 通过闭包参数传入 buildDynamic，彻底消除快切股票时的并发覆写竞态
      if (info.updatedAt) xbrl.updatedAt = info.updatedAt;
      var xCompany = (cik && info.company) ? info.company : null;
      if (cik && xCompany) xbrl.ciks[cik] = xCompany;
      if (!cik) {
        dynLoading[ticker] = false;
        dynReports[ticker] = { error: "SEC EDGAR 代码对照表中没有找到 " + ticker + "（可能是 ETF、基金或未在美国 SEC 注册的证券），暂无 SEC 财报卡片。", retryable: !!info.cikMapFailed, length: 0 };
        if (box.isConnected) paint(box);
        return;
      }
      // 与 sec.js 共用会话缓存：sec.js 存的是压缩格式 {name, rows, at}；buildDynamic 两种格式都兼容
      var cached = null;
      try { cached = JSON.parse(sessionStorage.getItem("sec.sub." + cik) || "null"); } catch (e) {}
      var p;
      if (cached && (cached.rows || (cached.data && cached.data.filings)) && Date.now() - cached.at < 5 * 60 * 1000) {
        p = Promise.resolve(cached.rows ? cached : cached.data);
      } else {
        var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
        var timer = null;
        var timeoutP = new Promise(function (_, rej) {
          timer = setTimeout(function () { if (ctrl) ctrl.abort(); rej(new Error("请求超时")); }, 10000);
        });
        p = Promise.race([
          fetch("https://data.sec.gov/submissions/CIK" + encodeURIComponent(cik) + ".json", ctrl ? { signal: ctrl.signal } : undefined).then(function (r) {
            if (!r.ok) throw new Error("HTTP " + r.status);
            return r.json();
          }),
          timeoutP
        ]).then(function (d) {
          clearTimeout(timer);
          return d;
        }, function (e) {
          clearTimeout(timer);
          throw e;
        });
      }
      p.then(function (d) {
        dynLoading[ticker] = false;
        dynReports[ticker] = buildDynamic(ticker, name, cik, d, xCompany || xbrl.ciks[cik] || null);
        refreshAll();
      }, function (e) {
        dynLoading[ticker] = false;
        // fallback: snapshot for tracked, otherwise link
        dynReports[ticker] = { error: "浏览器暂时无法直连 SEC EDGAR（" + (e && e.message || "网络错误") + "），请稍后重试或直接在 SEC 官网查看。", cik: cik, retryable: true };
        refreshAll();
      });
    }, function () {
      dynLoading[ticker] = false;
      dynReports[ticker] = { error: "加载 SEC 数据失败，请点击重试。", retryable: true };
      refreshAll();
    });
  }

  function docUrl(cik, acc, doc) {
    var cikInt = parseInt(cik, 10);
    var accClean = String(acc || "").replace(/-/g, "");
    if (!isFinite(cikInt) || cikInt <= 0 || !accClean) return "#";
    var base = "https://www.sec.gov/Archives/edgar/data/" + cikInt + "/" + encodeURIComponent(accClean) + "/";
    doc = String(doc || "");
    if (doc.indexOf("/") >= 0) doc = doc.split("/").pop();
    return doc ? base + encodeURIComponent(doc) : base;
  }

  function daysBetween(a, b) { return Math.abs(new Date(a) - new Date(b)) / 86400000; }

  function matchXbrl(x, end, annual) {
    if (!x || !end) return { row: null, prev: null };
    var rows = (annual ? x.a : x.q) || [];
    var row = null;
    rows.forEach(function (r) { if (!row && daysBetween(r[0], end) <= 10) row = r; });
    var prev = null;
    if (row) {
      var target = new Date(row[0]); target.setUTCFullYear(target.getUTCFullYear() - 1);
      rows.forEach(function (r) { if (!prev && Math.abs(new Date(r[0]) - target) / 86400000 <= 20) prev = r; });
    }
    return { row: row, prev: prev };
  }

  function buildDynamic(ticker, name, cik, d, xCompany) {
    var rows = [];
    var en;
    if (d.rows) {
      en = d.name || name;
      d.rows.forEach(function (r) { rows.push({ form: r[0], filed: r[1], end: r[2], acc: r[3], doc: r[4], items: r[5] || "", desc: r[6] || "" }); });
    } else {
      var rec = d.filings && d.filings.recent;
      if (!rec) return { error: "SEC 返回的数据格式异常。", cik: cik, retryable: true };
      en = d.name || name;
      for (var i = 0; i < rec.form.length; i++) {
        rows.push({ form: rec.form[i], filed: rec.filingDate[i], end: rec.reportDate[i], acc: rec.accessionNumber[i], doc: rec.primaryDocument[i], items: (rec.items && rec.items[i]) || "", desc: (rec.primaryDocDescription && rec.primaryDocDescription[i]) || "" });
      }
    }
    var x = xCompany || (xbrl && xbrl.ciks ? xbrl.ciks[cik] : null);
    var cur = x && x.cur || "USD";
    var qForms = { "10-Q": 1, "10-Q/A": 1, "10-QT": 1 };
    var aForms = { "10-K": 1, "10-KT": 1, "20-F": 1, "40-F": 1 };
    var out = [];
    var qs = rows.filter(function (r) { return qForms[r.form]; }).slice(0, 4);
    var ans = rows.filter(function (r) { return aForms[r.form]; }).slice(0, 1);
    var rel = rows.filter(function (r) { return /^8-K/.test(r.form) && /(^|,)2\.02(,|$)/.test(r.items); }).slice(0, 4);
    var f6 = rows.filter(function (r) { return /^6-K/.test(r.form); }).slice(0, 4);
    qs.forEach(function (r) { out.push(dynReport(ticker, name, en, cik, r, "quarterly", x, cur)); });
    ans.forEach(function (r) { out.push(dynReport(ticker, name, en, cik, r, "annual", x, cur)); });
    rel.forEach(function (r) { out.push(dynReport(ticker, name, en, cik, r, "earnings_release", x, cur)); });
    if (!qs.length && !ans.length) f6.forEach(function (r) { out.push(dynReport(ticker, name, en, cik, r, "earnings_release", x, cur)); });
    else if (!qs.length && f6.length) f6.forEach(function (r) { out.push(dynReport(ticker, name, en, cik, r, "sixk", x, cur)); });
    if (!out.length) return { error: "SEC EDGAR 最近的申报记录中没有找到该公司的 10-Q / 10-K / 20-F / 8-K 业绩公告。", cik: cik };
    out.sort(function (a, b) { return a.filingDate < b.filingDate ? 1 : a.filingDate > b.filingDate ? -1 : 0; });
    return out;
  }

  function itemsZh(items) {
    return String(items || "").split(",").map(function (it) { it = it.trim(); return it ? it + " " + (ITEMS[it] || "") : ""; }).filter(Boolean);
  }
  function itemsEn(items) {
    return String(items || "").split(",").map(function (it) { it = it.trim(); return it ? "Item " + it + (ITEMS_EN[it] ? " " + ITEMS_EN[it] : "") : ""; }).filter(Boolean);
  }

  function dynReport(ticker, name, en, cik, r, cat, x, cur) {
    var annual = cat === "annual" || /^20-F|^40-F|^10-K/.test(r.form);
    var sixk = cat === "sixk";
    var m = cat === "earnings_release" ? { row: null, prev: null } : matchXbrl(x, r.end, annual);
    var matchedAnnual = annual;
    if ((cat === "earnings_release" || sixk) && x) {
      // 业绩快报：匹配报告日之前最近结束的季度或年度
      var all = (x.q || []).map(function (q) { return { r: q, a: false }; }).concat((x.a || []).map(function (q) { return { r: q, a: true }; }));
      var best = null;
      all.forEach(function (o) {
        if (o.r[0] <= r.filed && daysBetween(o.r[0], r.filed) <= 100 && (!best || o.r[0] > best.r[0])) best = o;
      });
      if (best) {
        m = matchXbrl(x, best.r[0], best.a);
        matchedAnnual = !!best.a;
      }
    }
    var isAnnualData = annual || matchedAnnual;
    var row = m.row, prev = m.prev;
    var formZh = FORM_ZH[r.form] || r.form;
    var periodEnd = row ? row[0] : (r.end || "");
    var period = sixk ? "提交于 " + r.filed : periodEnd ? (isAnnualData ? "截至 " + periodEnd + " 财年" : "截至 " + periodEnd) : "提交于 " + r.filed;
    var chips = [];
    var yoy = row && prev ? pctOf(row[2], prev[2]) : null;
    if (row) {
      chips.push({ label: isAnnualData ? "全年营收" : "营收", value: bigZh(row[2], cur), sub: yoy !== null ? "同比 " + pctStr(yoy) : null });
      chips.push({ label: isAnnualData ? "全年净利润" : "净利润", value: bigZh(row[3], cur) });
      if (typeof row[4] === "number") chips.push({ label: "稀释 EPS", value: epsFmt(row[4]) + " " + (CUR_ZH[cur] || cur) });
    } else {
      chips.push({ label: "表格", value: r.form });
      if (r.items) chips.push({ label: "事项", value: itemsZh(r.items).map(function (t) { return t.split(" ")[0]; }).join("、") });
    }
    var headline;
    if (sixk) {
      headline = r.filed + " 提交 6-K 外国公司报告" + (row ? "；最近一期 SEC XBRL " + (isAnnualData ? "年度" : "") + "数据（截至 " + row[0] + "）：营收 " + bigZh(row[2], cur) + "，净利润 " + bigZh(row[3], cur) : "") + "。6-K 内容可能是业绩公告，也可能是其他公司公告，请打开原件确认。";
    } else if (row) {
      headline = (isAnnualData ? "财年" : "报告期") + "截至 " + row[0] + "：营收 " + bigZh(row[2], cur) + (yoy !== null ? "（同比 " + pctStr(yoy) + "）" : "") + "，净利润 " + bigZh(row[3], cur) + "。";
    } else if (cat === "earnings_release") {
      headline = r.filed + " 提交 " + r.form + "：" + (itemsZh(r.items).join("；") || "重大事件报告") + "。";
    } else {
      headline = r.filed + " 提交 " + r.form + " " + formZh + (r.end ? "，报告期截至 " + r.end : "") + "。";
    }
    var table = [];
    if (row) {
      table.push({ label: isAnnualData ? "财年截止" : "报告期截止", value: row[0], labelEn: isAnnualData ? "Fiscal year ended" : "Period ended", valueEn: row[0] });
      table.push({ label: isAnnualData ? "全年营收" : "营收", value: bigZh(row[2], cur), labelEn: isAnnualData ? "Annual revenue" : "Revenue", valueEn: bigEn(row[2], cur) });
      if (prev) {
        table.push({ label: "营收同比", value: pctStr(yoy), labelEn: "Revenue YoY", valueEn: pctStr(yoy) });
      }
      table.push({ label: isAnnualData ? "全年净利润" : "净利润", value: bigZh(row[3], cur), labelEn: isAnnualData ? "Annual net income (loss)" : "Net income (loss)", valueEn: bigEn(row[3], cur) });
      table.push({ label: "稀释每股收益", value: epsFmt(row[4]) + (typeof row[4] === "number" ? " " + (CUR_ZH[cur] || cur) : ""), labelEn: "Diluted EPS", valueEn: typeof row[4] === "number" ? (row[4] < 0 ? "-" : "") + Math.abs(row[4]).toFixed(2) + " " + cur : "—" });
      table.push({ label: "经营现金流" + (row[9] ? "（由累计值推算）" : ""), value: bigZh(row[5], cur), labelEn: "Operating cash flow" + (row[9] ? " (derived from YTD)" : ""), valueEn: bigEn(row[5], cur) });
      table.push({ label: "现金及等价物（期末）", value: bigZh(row[6], cur), labelEn: "Cash & equivalents (period end)", valueEn: bigEn(row[6], cur) });
      if (prev) {
        table.push({ label: "上年同期营收", value: bigZh(prev[2], cur), labelEn: "Revenue, prior-year period", valueEn: bigEn(prev[2], cur) });
        table.push({ label: "上年同期净利润", value: bigZh(prev[3], cur), labelEn: "Net income, prior-year period", valueEn: bigEn(prev[3], cur) });
      }
      table.push({ label: "XBRL 来源表格 / 提交日", value: (row[7] || "—") + " / " + (row[8] || "—"), labelEn: "XBRL source form / filed", valueEn: (row[7] || "—") + " / " + (row[8] || "—") });
    }
    var summary = en + "（" + ticker + "）于 " + r.filed + " 向 SEC 提交 " + r.form + "（" + formZh + "）" + (r.end ? "，报告期/事件日期 " + r.end : "") + "。" +
      (r.items ? "涉及事项：" + itemsZh(r.items).join("；") + "。" : "") +
      (row ? "下表为 SEC 官方 XBRL 中该报告期的核心财务科目（已译为中文）。" : "SEC 官方 XBRL 中暂未匹配到该报告期的结构化财务数据，请打开英文原件查看。");
    var highlights = [];
    if (row) {
      highlights.push("营收 " + bigZh(row[2], cur) + (yoy !== null ? "，同比 " + pctStr(yoy) : "") + "。");
      highlights.push("净利润 " + bigZh(row[3], cur) + (typeof row[4] === "number" ? "，稀释每股收益 " + epsFmt(row[4]) + " " + (CUR_ZH[cur] || cur) : "") + "。");
      if (typeof row[5] === "number") highlights.push("经营现金流 " + bigZh(row[5], cur) + (typeof row[6] === "number" ? "；期末现金及等价物 " + bigZh(row[6], cur) : "") + "。");
    }
    if (r.items) highlights.push("8-K 事项：" + itemsZh(r.items).join("；") + "。");
    var url = docUrl(cik, r.acc, r.doc);
    var keyEn = [en + " filed Form " + r.form + " with the SEC on " + r.filed + (r.end ? " (period/event date " + r.end + ")" : "") + "."];
    if (r.desc && r.desc !== r.form) keyEn.push("Document description: " + r.desc);
    if (r.items) keyEn = keyEn.concat(itemsEn(r.items));
    if (row) keyEn.push("SEC XBRL: revenue " + bigEn(row[2], cur) + ", net income " + bigEn(row[3], cur) + (typeof row[4] === "number" ? ", diluted EPS " + row[4].toFixed(2) : "") + " for the period ended " + row[0] + ".");
    return {
      id: "dyn-" + ticker + "-" + r.acc + "-" + cat,
      symbol: ticker, companyZh: name, companyEn: en,
      category: sixk ? "earnings_release" : cat,
      form: r.form,
      formLabel: (sixk ? "公告 " : cat === "quarterly" ? "季报 " : cat === "annual" ? "年报 " : "业绩快报 ") + r.form,
      period: period,
      filingDate: r.filed,
      periodEnd: periodEnd,
      coreMetrics: chips,
      headlineZh: headline,
      dynamic: true,
      detailZh: {
        summary: summary, highlights: highlights, segments: [], segmentsTitle: "", guidanceOrOutlook: [], risks: [], financialTable: table,
        note: "内容由 SEC 公告元数据与官方 XBRL 数字自动翻译生成，不含人工解读；完整正文请使用「全文网页翻译」或查看英文原件。"
      },
      originalEn: {
        title: en + " Form " + r.form + (r.end ? " (period/event date " + r.end + ")" : ""),
        form: r.form, filingDate: r.filed, periodEnd: r.end, accessionNumber: r.acc, cik: cik, items: r.items,
        sourceLabel: "SEC EDGAR", keyFactsEn: keyEn, originalUrl: url, originalLanguage: "en"
      }
    };
  }

  // ------------------------------------------------------------ modal
  function findReport(id, sym) {
    var c = companyOf(sym);
    if (c) for (var i = 0; i < c.reports.length; i++) if (c.reports[i].id === id) return c.reports[i];
    var d = dynReports[sym];
    if (d && d.length) for (var j = 0; j < d.length; j++) if (d[j].id === id) return d[j];
    for (var k in dynReports) {
      var arr = dynReports[k];
      if (arr && arr.length) for (var n = 0; n < arr.length; n++) if (arr[n].id === id) return arr[n];
    }
    return null;
  }

  function listHtml(title, arr) {
    if (!arr || !arr.length) return "";
    return '<section class="em-sec"><h4>' + esc(title) + "</h4><ul>" + arr.map(function (t) { return "<li>" + esc(t) + "</li>"; }).join("") + "</ul></section>";
  }

  function zhTab(r) {
    var d = r.detailZh || {};
    var o = r.originalEn || {};
    var isZhNative = o.originalLanguage === "zh" || r.summaryMode === "f10_zh";
    var modeBadge = r.summaryMode === "curated_zh"
      ? '<div style="margin-bottom:8px"><span class="src-badge src-curated">中文摘要（人工翻译自官方文件）</span></div>'
      : r.summaryMode === "f10_zh"
      ? '<div style="margin-bottom:8px"><span class="src-badge src-auto">基于东方财富 F10 真实财报数据整理</span></div>'
      : (r.summaryMode === "auto_financials" || r.summaryOrigin === "auto_financials")
      ? '<div style="margin-bottom:8px"><span class="src-badge src-auto">基于 Yahoo Finance / SK hynix IR 真实财务数据自动整理</span></div>'
      : '<div style="margin-bottom:8px"><span class="src-badge src-auto">基于 SEC XBRL 官方数据自动整理</span></div>';
    var h = modeBadge + '<div class="em-summary">' + esc(d.summary || r.headlineZh || "") + "</div>";
    h += listHtml("核心亮点", d.highlights);
    h += listHtml(d.segmentsTitle || "业务要点", d.segments);
    if (d.financialTable && d.financialTable.length) {
      h += '<section class="em-sec"><h4>财务明细（中文）</h4><div class="table-wrap"><table class="em-table"><thead><tr><th>科目</th><th>数值</th></tr></thead><tbody>' +
        d.financialTable.map(function (t) { return "<tr><td>" + esc(t.label) + "</td><td>" + esc(t.value) + "</td></tr>"; }).join("") + "</tbody></table></div></section>";
    }
    h += listHtml("指引与展望", d.guidanceOrOutlook);
    h += listHtml("主要风险", d.risks);
    if (d.note) h += '<p class="note">' + esc(d.note) + "</p>";
    h += '<div class="em-actions">';
    if (isZhNative && Array.isArray(o.officialLinks) && o.officialLinks.length) {
      o.officialLinks.forEach(function (lk, idx) {
        h += '<a class="btn' + (idx === 0 ? " em-btn-primary" : "") + '" href="' + esc(safeUrl(lk[1])) + '" target="_blank" rel="noopener noreferrer">' + esc(lk[0]) + " ↗</a>";
      });
    } else {
      if (o.originalUrl) h += '<a class="btn em-btn-primary" href="' + esc(translateUrl(o.originalUrl)) + '" target="_blank" rel="noopener noreferrer">全文网页翻译（中译 SEC 原文） ↗</a>';
      if (o.earningsReleaseUrl) h += '<a class="btn" href="' + esc(translateUrl(o.earningsReleaseUrl)) + '" target="_blank" rel="noopener noreferrer">翻译业绩新闻稿全文 ↗</a>';
    }
    h += "</div>";
    if (!isZhNative) {
      h += '<p class="note">中文内容为对英文原件的翻译与整理；“全文网页翻译”通过 Google 翻译打开英文原件的中文网页版（需网络可访问 Google）。</p>';
    }
    return h;
  }

  function enTab(r) {
    var o = r.originalEn || {};
    var meta = [
      ["Form", o.form], ["Filing Date", o.filingDate], ["Period / Event Date", o.periodEnd], ["Accession Number", o.accessionNumber],
      ["CIK", o.cik], ["Items", o.items], ["Exhibit", o.exhibit], ["Source", o.sourceLabel]
    ].filter(function (x) { return x[1]; });
    var h = '<div class="em-en-title" lang="en">' + esc(o.title || "") + "</div>";
    h += '<div class="table-wrap"><table class="em-table em-meta"><tbody>' + meta.map(function (x) { return '<tr><td lang="en">' + esc(x[0]) + '</td><td lang="en">' + esc(x[1]) + "</td></tr>"; }).join("") + "</tbody></table></div>";
    var facts = (o.keyFactsEn || []).filter(Boolean);
    if (facts.length) h += '<section class="em-sec"><h4 lang="en">Key facts (original English)</h4><ul lang="en">' + facts.map(function (t) { return "<li>" + esc(t) + "</li>"; }).join("") + "</ul></section>";
    var d = r.detailZh || {};
    if (d.financialTable && d.financialTable.some(function (t) { return t.labelEn; })) {
      h += '<section class="em-sec"><h4 lang="en">Financial line items (English)</h4><div class="table-wrap"><table class="em-table"><thead><tr><th lang="en">Line item</th><th lang="en">Value</th></tr></thead><tbody>' +
        d.financialTable.map(function (t) { return '<tr><td lang="en">' + esc(t.labelEn || t.label) + '</td><td lang="en">' + esc(t.valueEn || t.value) + "</td></tr>"; }).join("") + "</tbody></table></div></section>";
    }
    h += '<div class="em-actions">';
    if (o.originalUrl) h += '<a class="btn em-btn-primary" data-earn-original href="' + esc(safeUrl(o.originalUrl)) + '" target="_blank" rel="noopener noreferrer">打开官方英文原件 (SEC / IR) ↗</a>';
    if (o.earningsReleaseUrl) h += '<a class="btn" href="' + esc(safeUrl(o.earningsReleaseUrl)) + '" target="_blank" rel="noopener noreferrer">英文业绩新闻稿 (8-K EX-99.1) ↗</a>';
    if (o.coverUrl) h += '<a class="btn" href="' + esc(safeUrl(o.coverUrl)) + '" target="_blank" rel="noopener noreferrer">8-K 封面文件 ↗</a>';
    h += '<button type="button" class="btn" data-earn-copy>复制英文原文摘要</button><span class="em-copy-status muted small" aria-live="polite"></span></div>';
    if (o.originalUrl) h += '<p class="note em-url" lang="en">' + esc(o.originalUrl) + "</p>";
    return h;
  }

  function englishText(r) {
    var o = r.originalEn || {};
    var lines = [o.title || ""];
    [["Form", o.form], ["Filing Date", o.filingDate], ["Period End", o.periodEnd], ["Accession Number", o.accessionNumber], ["CIK", o.cik], ["Items", o.items]].forEach(function (x) { if (x[1]) lines.push(x[0] + ": " + x[1]); });
    (o.keyFactsEn || []).filter(Boolean).forEach(function (t) { lines.push("- " + t); });
    var d = r.detailZh || {};
    (d.financialTable || []).forEach(function (t) { if (t.labelEn) lines.push(t.labelEn + ": " + (t.valueEn || t.value)); });
    if (o.originalUrl) lines.push("Original document: " + o.originalUrl);
    return lines.join("\n");
  }

  function ensureModal() {
    if (modal) return modal;
    modal = document.createElement("div");
    modal.className = "earn-modal";
    modal.hidden = true;
    modal.innerHTML = '<div class="em-backdrop" data-earn-close></div>' +
      '<div class="em-dialog" role="dialog" aria-modal="true" aria-labelledby="em-title">' +
      '<div class="em-head"><div class="em-titles"><div class="em-company" id="em-title"></div><div class="em-sub"></div></div>' +
      '<button type="button" class="em-close" data-earn-close aria-label="关闭">×</button></div>' +
      '<div class="em-tabs" role="tablist"><button type="button" role="tab" data-earn-tab="zh">中文翻译与完整明细</button><button type="button" role="tab" data-earn-tab="en">英文原文摘录（附官网原件链接）</button></div>' +
      '<div class="em-body"></div></div>';
    document.body.appendChild(modal);
    return modal;
  }

  function renderModal() {
    var r = modalState.report;
    var isZhNative = !!(r && ((r.originalEn && r.originalEn.originalLanguage === "zh") || r.summaryMode === "f10_zh"));
    if (isZhNative && modalState.tab === "en") modalState.tab = "zh";
    modal.querySelector(".em-company").textContent = r.companyZh + " " + r.symbol + " · " + (r.formLabel || "") + " · " + r.period;
    modal.querySelector(".em-sub").textContent = (r.companyEn || "") + (r.filingDate ? (isZhNative ? " · 报告期 " : " · 提交日期 ") + r.filingDate : "") + (!isZhNative && r.periodEnd ? " · 报告期截止 " + r.periodEnd : "");
    var tabs = modal.querySelectorAll("[data-earn-tab]");
    for (var i = 0; i < tabs.length; i++) {
      var tk = tabs[i].getAttribute("data-earn-tab");
      if (tk === "en") tabs[i].hidden = isZhNative;
      else if (tk === "zh") tabs[i].textContent = isZhNative ? "财报核心明细（东方财富 F10）" : "中文翻译与完整明细";
      tabs[i].setAttribute("aria-selected", tk === modalState.tab);
    }
    modal.querySelector(".em-body").innerHTML = modalState.tab === "en" ? enTab(r) : zhTab(r);
    modal.querySelector(".em-body").scrollTop = 0;
  }

  function openModal(r) {
    ensureModal();
    lastFocus = document.activeElement;
    modalState = { report: r, tab: "zh" };
    modal.hidden = false;
    document.documentElement.classList.add("earn-lock");
    renderModal();
    var c = modal.querySelector(".em-close");
    if (c) c.focus();
  }
  function closeModal() {
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    modalState = null;
    if (!document.querySelector(".earn-modal:not([hidden])")) document.documentElement.classList.remove("earn-lock");
    if (lastFocus && lastFocus.focus) try { lastFocus.focus({ preventScroll: true }); } catch (e) {}
  }

  function copyText(text, statusEl) {
    function done(ok) { if (statusEl) statusEl.textContent = ok ? "已复制" : "复制失败，请手动选择文字复制"; }
    if (SD.copyText) { SD.copyText(text).then(done); return; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); });
    } else done(false);
  }

  // ------------------------------------------------------------ events
  document.addEventListener("click", function (e) {
    var t = e.target.closest && e.target.closest("[data-earn-scope],[data-earn-type],[data-earn-company],[data-earn-open],[data-earn-close],[data-earn-tab],[data-earn-copy],[data-earn-retry]");
    if (!t) return;
    if (t.hasAttribute("data-earn-retry")) {
      var rk = t.getAttribute("data-earn-retry");
      if (rk) { delete dynReports[rk]; delete dynLoading[rk]; }
      refreshAll();
      return;
    }
    if (t.hasAttribute("data-earn-scope")) { ui.scope = t.getAttribute("data-earn-scope"); refreshAll(); return; }
    if (t.hasAttribute("data-earn-type")) { ui.type = t.getAttribute("data-earn-type"); refreshAll(); return; }
    if (t.hasAttribute("data-earn-company")) { ui.company = t.getAttribute("data-earn-company") || null; refreshAll(); return; }
    if (t.hasAttribute("data-earn-open")) {
      var r = findReport(t.getAttribute("data-earn-open"), t.getAttribute("data-earn-sym"));
      if (r) openModal(r);
      return;
    }
    if (t.hasAttribute("data-earn-close")) { closeModal(); return; }
    if (t.hasAttribute("data-earn-tab")) { if (modalState) { modalState.tab = t.getAttribute("data-earn-tab"); renderModal(); } return; }
    if (t.hasAttribute("data-earn-copy")) { if (modalState) copyText(englishText(modalState.report), modal.querySelector(".em-copy-status")); return; }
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
  H.analysisHtml = moduleHtml;

  var prevAfter = H.afterRender;
  H.afterRender = function (s, info) {
    if (prevAfter) prevAfter(s, info);
    var boxes = document.querySelectorAll(".earn[data-earn-ticker]");
    if (!boxes.length) return;
    loadArchive().then(function () {
      for (var i = 0; i < boxes.length; i++) if (boxes[i].isConnected) paint(boxes[i]);
    });
  };

  window.StockEarnings = { open: openModal, close: closeModal, ui: ui, buildCnHkReports: buildCnHkReports };
})();
