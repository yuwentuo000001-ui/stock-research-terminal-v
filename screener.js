/* 全美股公司筛选与对比卡片模块（#screener）
 * 数据全部来自官方公开来源，零编造：
 *   1. data/universe.json：NASDAQ Trader 全美股名单（NASDAQ / NYSE / AMEX，约 12,064 家）
 *   2. data/us_screener.json：SEC EDGAR 官方 XBRL Frames API（最近两个完整年度的经营现金流、自由现金流、营收、净利润、毛利、资产负债等）
 *   3. data/sec_cik.json & data/sec_xbrl_shards/*.json：SEC 官方 CIK 映射与公司级 XBRL 补充
 *   4. https://data.sec.gov/submissions/CIK{cik}.json：浏览器按需直连 SEC EDGAR 官方接口，获取 SIC 行业/主营业务分类与最新 10-K/20-F 原文链接
 * 仅在用户进入「公司筛选」Tab 时懒加载，不影响首页首屏加载速度。
 */
(function () {
  "use strict";

  var LS_CARDS = "stockdash.screener.cards.v1";
  var SS_SUBS = "stockdash.screener.subs.v2";
  var DEFAULT_CARDS = ["NVDA", "INTC", "ORCL", "TSLA", "AAPL"];

  var store = {
    loading: false,
    loaded: false,
    error: null,
    meta: null,
    usList: [],          // [{ sym, zh, en, ex, aliases, hay }]
    usBySym: {},         // sym -> item
    finBySym: {},        // sym -> normalized financial object
    finRows: [],         // array of normalized financial objects (sorted)
    cikMap: {},          // sym -> 10-digit CIK
    subs: {},            // cik10 -> { status, sic, sicDesc, entityName, state, form10k, filingDate10k, url10k }
    shardLoaded: {},     // shardKey -> Promise
    shardData: {}        // sym -> normalized financial object from local shard
  };

  var ui = {
    query: "",
    searchOpen: false,
    cfFilter: "all",     // all | ocf_pos | ocf_neg | fcf_pos | fcf_neg
    exFilter: "all",     // all | NASDAQ | NYSE | AMEX
    profFilter: "all",   // all | ni_pos | ni_neg | rev_up
    sortBy: "ocf_desc",  // ocf_desc | ocf_asc | fcf_desc | rev_desc | yoy_desc
    advOpen: false,      // 高级筛选折叠状态（默认折叠，保持界面清爽）
    resultsOpen: false,  // 筛选结果列表折叠状态（选择筛选条件时自动展开）
    resultsLimit: 12,
    expandedCards: {},   // sym -> true（单张卡片详细指标展开状态）
    cards: null,         // string[]
    host: null
  };

  // ---------------------------------------------------------------- utils
  function esc(s) {
    return String(s === null || s === undefined ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function isNum(v) { return typeof v === "number" && isFinite(v); }
  function safeUrl(u) {
    var SD = window.StockDash;
    return SD && SD.safeUrl ? SD.safeUrl(u) : (/^https?:\/\//i.test(String(u || "")) ? u : "#");
  }

  function fmtUsd(v, signed) {
    if (!isNum(v)) return "—";
    var abs = Math.abs(v);
    var sign = v < 0 ? "−" : (signed && v > 0 ? "+" : "");
    if (abs >= 1e12) return sign + "$" + (abs / 1e12).toFixed(2) + "T";
    if (abs >= 1e9) return sign + "$" + (abs / 1e9).toFixed(2) + "B";
    if (abs >= 1e6) return sign + "$" + (abs / 1e6).toFixed(abs >= 1e8 ? 1 : 2) + "M";
    if (abs >= 1e3) return sign + "$" + (abs / 1e3).toFixed(1) + "K";
    return sign + "$" + Math.round(abs).toLocaleString("en-US");
  }

  function fmtPct(v, signed) {
    if (!isNum(v)) return "—";
    var sign = v < 0 ? "−" : (signed && v > 0 ? "+" : "");
    return sign + Math.abs(v).toFixed(1) + "%";
  }

  function cikUrl(cik) {
    if (!cik) return "https://www.sec.gov/edgar/searchedgar/companysearch";
    return "https://www.sec.gov/edgar/browse/?CIK=" + encodeURIComponent(cik);
  }

  function tickerVariants(sym) {
    var s = String(sym || "").trim().toUpperCase();
    var out = [s];
    [[".", "-"], ["-", "."], ["/", "-"], ["/", "."]].forEach(function (p) {
      if (s.indexOf(p[0]) >= 0) {
        var v = s.split(p[0]).join(p[1]);
        if (out.indexOf(v) < 0) out.push(v);
      }
    });
    return out;
  }

  function lookupCik(sym) {
    var fin = store.finBySym[sym];
    if (fin && fin.cik) return fin.cik;
    var vs = tickerVariants(sym);
    for (var i = 0; i < vs.length; i++) {
      if (store.cikMap[vs[i]]) return store.cikMap[vs[i]];
    }
    return "";
  }

  // ---------------------------------------------------------------- persistence
  function loadCards() {
    if (ui.cards !== null) return ui.cards;
    try {
      var raw = localStorage.getItem(LS_CARDS);
      if (raw === null) {
        // 从未初始化过：预置 5 家知名美股，便于首次打开立即可看
        ui.cards = DEFAULT_CARDS.slice();
        saveCards();
        return ui.cards;
      }
      var parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        var seen = {}, clean = [];
        parsed.forEach(function (x) {
          var s = String(x || "").trim().toUpperCase();
          if (s && !seen[s]) { seen[s] = true; clean.push(s); }
        });
        ui.cards = clean;
        return ui.cards;
      }
    } catch (e) {}
    ui.cards = DEFAULT_CARDS.slice();
    return ui.cards;
  }

  function saveCards() {
    try { localStorage.setItem(LS_CARDS, JSON.stringify(ui.cards || [])); } catch (e) {}
  }

  function loadSubsCache() {
    try {
      var raw = sessionStorage.getItem(SS_SUBS);
      if (raw) {
        var obj = JSON.parse(raw);
        if (obj && typeof obj === "object") {
          // [FIX-H4] 原先直接恢复整个 sessionStorage 对象（包含并发期间写入的 status:"loading"），导致刷新页面后对应卡片永久跳过请求并卡在加载中
          var clean = {};
          Object.keys(obj).forEach(function (k) {
            if (obj[k] && obj[k].status === "ok") clean[k] = obj[k];
          });
          store.subs = clean;
        }
      }
    } catch (e) {}
  }

  function saveSubsCache() {
    try {
      // [FIX-H4] 仅持久化已完成的 status:"ok" 条目，避免把进行中的 loading 状态序列化到 sessionStorage
      var persist = {};
      var okKeys = Object.keys(store.subs).filter(function (k) {
        return store.subs[k] && store.subs[k].status === "ok";
      });
      if (okKeys.length > 160) okKeys = okKeys.slice(okKeys.length - 160);
      okKeys.forEach(function (k) { persist[k] = store.subs[k]; });
      sessionStorage.setItem(SS_SUBS, JSON.stringify(persist));
    } catch (e) {}
  }

  function hasCard(sym) {
    return loadCards().indexOf(sym) >= 0;
  }

  function addCard(sym) {
    var s = String(sym || "").trim().toUpperCase();
    if (!s) return false;
    var list = loadCards();
    if (list.indexOf(s) >= 0) return false;
    list.unshift(s); // 新添加的置顶，方便用户立刻看到
    ui.cards = list;
    saveCards();
    enrichCard(s);
    redraw();
    return true;
  }

  function removeCard(sym) {
    var s = String(sym || "").trim().toUpperCase();
    var list = loadCards();
    var idx = list.indexOf(s);
    if (idx < 0) return false;
    list.splice(idx, 1);
    delete ui.expandedCards[s];
    ui.cards = list;
    saveCards();
    redraw();
    return true;
  }

  // ---------------------------------------------------------------- data loading (lazy on #screener)
  function fetchJson(url) {
    // [FIX-B4] 修复缺少局部变量声明 var SD = window.StockDash 导致 ReferenceError 卡死筛选页的问题
    var SD = window.StockDash;
    if (SD && typeof SD.fetchJson === "function") return SD.fetchJson(url);
    return fetch(url, { cache: "no-cache" }).then(function (r) {
      if (!r.ok) throw new Error(url + " HTTP " + r.status);
      return r.json();
    });
  }

  function ensureData() {
    if (store.loaded) return Promise.resolve();
    if (store.loading) return store.loading;
    loadSubsCache();
    store.error = null;
    store.loading = Promise.all([
      fetchJson("data/us_screener.json"),
      fetchJson("data/universe.json")
    ]).then(function (res) {
      var sc = res[0] || {};
      var uni = res[1] || {};

      store.meta = {
        updatedAt: sc.updatedAt || "",
        universeUpdatedAt: uni.updatedAt || "",
        source: sc.source || "SEC EDGAR 官方 XBRL Frames API",
        sourceUrl: sc.sourceUrl || "https://www.sec.gov/edgar/sec-api-documentation",
        periods: sc.periods || [],
        universeUsCount: sc.universeUsCount || 0,
        coveredCount: sc.coveredCount || 0,
        ocfPositiveCount: sc.ocfPositiveCount || 0,
        ocfNegativeCount: sc.ocfNegativeCount || 0,
        fcfPositiveCount: sc.fcfPositiveCount || 0,
        fcfNegativeCount: sc.fcfNegativeCount || 0
      };
      store.cikMap = store.cikMap || {};

      // 解析全美股名单（universe.json 中 market === "US"）
      var aliases = uni.aliases || {};
      var usList = [];
      var usBySym = {};
      (uni.rows || []).forEach(function (r) {
        if (!r || r.length < 5 || r[4] !== "US") return;
        var sym = String(r[0] || "").toUpperCase();
        var zh = r[1] || "";
        var en = r[2] || "";
        var ex = r[3] || "";
        var al = aliases[sym] || [];
        var item = {
          sym: sym,
          zh: zh,
          en: en,
          ex: ex,
          hay: (sym + " " + zh + " " + en + " " + al.join(" ")).toLowerCase()
        };
        usList.push(item);
        usBySym[sym] = item;
      });
      store.usList = usList;
      store.usBySym = usBySym;

      // 解析 SEC XBRL 财务索引
      var finRows = [];
      var finBySym = {};
      (sc.rows || []).forEach(function (r) {
        if (!r || !r[0]) return;
        var sym = String(r[0]).toUpperCase();
        var obj = {
          sym: sym,
          cik: r[1] || "",
          ex: r[2] || (usBySym[sym] ? usBySym[sym].ex : ""),
          period: r[3] || "",
          end: r[4] || "",
          ocf: isNum(r[5]) ? r[5] : null,
          capex: isNum(r[6]) ? r[6] : null,
          fcf: isNum(r[7]) ? r[7] : null,
          rev: isNum(r[8]) ? r[8] : null,
          revPrev: isNum(r[9]) ? r[9] : null,
          revYoY: isNum(r[10]) ? r[10] : null,
          ni: isNum(r[11]) ? r[11] : null,
          gp: isNum(r[12]) ? r[12] : null,
          gm: isNum(r[13]) ? r[13] : null,
          nm: isNum(r[14]) ? r[14] : null,
          cash: isNum(r[15]) ? r[15] : null,
          assets: isNum(r[16]) ? r[16] : null,
          liab: isNum(r[17]) ? r[17] : null,
          eq: isNum(r[18]) ? r[18] : null,
          dta: isNum(r[19]) ? r[19] : null,
          rd: isNum(r[20]) ? r[20] : null,
          accn: r[21] || "",
          loc: r[22] || "",
          bsEnd: r[23] || "",
          sourceType: "SEC EDGAR XBRL Frames"
        };
        finRows.push(obj);
        finBySym[sym] = obj;
      });
      store.finRows = finRows;
      store.finBySym = finBySym;
      // 按与 filteredRows() 一致的 CIK 去重口径统计各筛选按钮数量，避免与下方「符合条件 N 家」口径不一致
      var seenCik = {};
      var dc = { covered: 0, ocfPos: 0, ocfNeg: 0, fcfPos: 0, fcfNeg: 0 };
      finRows.forEach(function (r) {
        var k = r.cik || ("SYM:" + r.sym);
        if (seenCik[k]) return;
        seenCik[k] = true;
        dc.covered++;
        if (isNum(r.ocf)) {
          if (r.ocf > 0) dc.ocfPos++;
          else if (r.ocf < 0) dc.ocfNeg++;
        }
        if (isNum(r.fcf)) {
          if (r.fcf > 0) dc.fcfPos++;
          else if (r.fcf < 0) dc.fcfNeg++;
        }
      });
      store.dedupCounts = dc;
      store.loaded = true;
      store.loading = false;

      // 对当前看板上的卡片触发按需 SEC Submissions 补全（SIC 主营业务与 10-K 原文链接）
      loadCards().forEach(enrichCard);
      redraw();
    }).catch(function (err) {
      store.loading = false;
      store.error = err ? err.message : "加载失败";
      redraw();
    });
    return store.loading;
  }

  function patchCardEl(sym) {
    if (!ui.host || !isScreenerActive()) return false;
    var btn = null;
    var btns = ui.host.querySelectorAll(".sc-card [data-sc-toggle]");
    for (var i = 0; i < btns.length; i++) {
      if (btns[i].getAttribute("data-sc-toggle") === sym) { btn = btns[i]; break; }
    }
    var cardEl = btn && btn.closest(".sc-card");
    if (!cardEl || !cardEl.parentNode) return false;
    var tmp = document.createElement("div");
    tmp.innerHTML = renderCard(sym);
    if (!tmp.firstElementChild) return false;
    cardEl.parentNode.replaceChild(tmp.firstElementChild, cardEl);
    return true;
  }

  function patchCardsByCik(cik) {
    if (!ui.host || !isScreenerActive()) return;
    var cards = loadCards();
    cards.forEach(function (sym) {
      if (lookupCik(sym) === cik) patchCardEl(sym);
    });
  }

  // 按需加载本地 SEC XBRL 分片（仅当用户添加了 us_screener.json 未收录的美股时）
  function ensureShardFor(sym) {
    if (store.finBySym[sym] || store.shardData[sym]) return;
    var ch = sym.charAt(0).toUpperCase();
    var key = /^[A-Z]$/.test(ch) ? ch : "other";
    if (!store.shardLoaded[key]) {
      store.shardLoaded[key] = fetchJson("data/sec_xbrl_shards/" + key + ".json").then(function (d) {
        var tickers = (d && d.tickers) || {};
        var ciks = (d && d.ciks) || {};
        Object.keys(tickers).forEach(function (t) {
          var c = tickers[t];
          var comp = ciks[c];
          if (!comp || !Array.isArray(comp.a) || !comp.a.length) return;
          var ann = comp.a.slice().sort(function (a, b) { return String(b[0] || "").localeCompare(String(a[0] || "")); });
          var latest = ann[0];
          var prev = ann[1] || null;
          var rev = isNum(latest[2]) ? latest[2] : null;
          var ni = isNum(latest[3]) ? latest[3] : null;
          var ocf = isNum(latest[5]) ? latest[5] : null;
          var cash = isNum(latest[6]) ? latest[6] : null;
          var revPrev = prev && isNum(prev[2]) ? prev[2] : null;
          var revYoY = (rev !== null && revPrev !== null && revPrev > 0) ? Math.round((rev - revPrev) / revPrev * 1000) / 10 : null;
          var nm = (ni !== null && rev !== null && rev > 0) ? Math.round(ni / rev * 1000) / 10 : null;
          var endD = String(latest[0] || "");
          store.shardData[t.toUpperCase()] = {
            sym: t.toUpperCase(),
            cik: c,
            ex: store.usBySym[t.toUpperCase()] ? store.usBySym[t.toUpperCase()].ex : "",
            period: endD.length >= 4 ? "FY" + endD.slice(0, 4) : "FY",
            end: endD,
            cur: comp.cur || "USD",
            ocf: ocf, capex: null, fcf: null,
            rev: rev, revPrev: revPrev, revYoY: revYoY,
            ni: ni, gp: null, gm: null, nm: nm,
            cash: cash, assets: null, liab: null, eq: null, dta: null,
            rd: null, accn: "", loc: "", bsEnd: cash !== null ? endD : "",
            sourceType: "SEC EDGAR Company Facts"
          };
        });
        loadCards().forEach(function (cardSym) {
          if (store.shardData[cardSym]) patchCardEl(cardSym);
        });
      }).catch(function () {
        delete store.shardLoaded[key];
      });
    }
  }

  var cikMapPromise = null;
  function ensureCikMap() {
    if (store.cikMapLoaded) return Promise.resolve();
    if (cikMapPromise) return cikMapPromise;
    cikMapPromise = fetchJson("data/sec_cik.json").then(function (d) {
      store.cikMap = (d && d.map) || {};
      store.cikMapLoaded = true;
    }).catch(function () {
      cikMapPromise = null;
    });
    return cikMapPromise;
  }

  // 按需直连 SEC EDGAR Submissions API 获取官方 SIC 行业/主营业务分类与最新 10-K/20-F 原文链接
  var subQueue = [];
  var subActive = 0;
  function drainSubQueue() {
    while (subActive < 4 && subQueue.length) {
      var cik = subQueue.shift();
      fetchSubmission(cik);
    }
  }

  function fetchSubmission(cik) {
    if (!cik) return;
    if (store.subs[cik] && (store.subs[cik].status === "ok" || store.subs[cik].status === "loading")) return;
    store.subs[cik] = { status: "loading" };
    subActive++;
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = null;
    var timeoutP = new Promise(function (_, rej) {
      timer = setTimeout(function () { if (ctrl) ctrl.abort(); rej(new Error("请求超时")); }, 10000);
    });
    var reqOpts = { headers: { Accept: "application/json" } };
    if (ctrl) reqOpts.signal = ctrl.signal;
    Promise.race([
      fetch("https://data.sec.gov/submissions/CIK" + encodeURIComponent(cik) + ".json", reqOpts).then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      }),
      timeoutP
    ]).then(function (d) {
      clearTimeout(timer);
      var rec = (d && d.filings && d.filings.recent) || {};
      var forms = rec.form || [];
      var accns = rec.accessionNumber || [];
      var docs = rec.primaryDocument || [];
      var dates = rec.filingDate || [];
      var form10k = "", date10k = "", url10k = "";
      var primaryIdx = -1, amendIdx = -1;
      for (var i = 0; i < forms.length; i++) {
        var fm = String(forms[i] || "").toUpperCase();
        if (primaryIdx < 0 && (fm === "10-K" || fm === "20-F" || fm === "40-F")) {
          primaryIdx = i;
          break;
        }
        if (amendIdx < 0 && (fm === "10-K/A" || fm === "20-F/A" || fm === "40-F/A")) {
          amendIdx = i;
        }
      }
      var pickIdx = primaryIdx >= 0 ? primaryIdx : amendIdx;
      if (pickIdx >= 0) {
        form10k = String(forms[pickIdx] || "").toUpperCase();
        date10k = dates[pickIdx] || "";
        var accClean = String(accns[pickIdx] || "").replace(/-/g, "");
        var cikInt = parseInt(cik, 10);
        var docName = String(docs[pickIdx] || "").split("/").pop();
        if (accClean && docName && isFinite(cikInt) && cikInt > 0) {
          url10k = "https://www.sec.gov/Archives/edgar/data/" + cikInt + "/" + encodeURIComponent(accClean) + "/" + encodeURIComponent(docName);
        }
      }
      store.subs[cik] = {
        status: "ok",
        sic: d.sic ? String(d.sic) : "",
        sicDesc: d.sicDescription ? String(d.sicDescription) : "",
        entityName: d.name ? String(d.name) : "",
        state: d.stateOfIncorporation ? String(d.stateOfIncorporation) : "",
        form10k: form10k,
        filingDate10k: date10k,
        url10k: url10k
      };
      saveSubsCache();
    }).catch(function () {
      clearTimeout(timer);
      store.subs[cik] = { status: "err" };
    }).then(function () {
      subActive = Math.max(0, subActive - 1);
      drainSubQueue();
      patchCardsByCik(cik);
    });
  }

  function queueSubFor(cik) {
    if (cik && (!store.subs[cik] || store.subs[cik].status === "err")) {
      if (subQueue.indexOf(cik) < 0) subQueue.push(cik);
      drainSubQueue();
    }
  }

  function enrichCard(sym) {
    var s = String(sym || "").toUpperCase();
    if (!store.finBySym[s]) ensureShardFor(s);
    var cik = lookupCik(s);
    if (cik) {
      queueSubFor(cik);
    } else if (!store.cikMapLoaded) {
      ensureCikMap().then(function () {
        var c2 = lookupCik(s);
        if (c2) {
          patchCardEl(s);
          queueSubFor(c2);
        }
      });
    }
  }

  // ---------------------------------------------------------------- deterministic evidence-backed analysis (ZERO fabrication)
  function getFin(sym) {
    return store.finBySym[sym] || store.shardData[sym] || null;
  }

  function getConfigNote(sym) {
    var SD = window.StockDash;
    if (!SD || !SD.state || !SD.state.config || !Array.isArray(SD.state.config.watchlist)) return "";
    var list = SD.state.config.watchlist;
    for (var i = 0; i < list.length; i++) {
      if (list[i].ticker === sym && list[i].note) return list[i].note;
    }
    return "";
  }

  function formatPeriodText(fin) {
    if (!fin) return "暂无 SEC XBRL 年报";
    if (fin.end) return "财年截至 " + fin.end;
    return fin.period || "最新财年";
  }

  function isFinancialCompany(sub) {
    if (!sub || sub.status !== "ok") return false;
    var sicNum = parseInt(sub.sic, 10);
    if (isFinite(sicNum) && sicNum >= 6000 && sicNum <= 6999) return true;
    var desc = String(sub.sicDesc || "");
    return /bank|insur|financ|broker|credit|reit|real estate investment|savings|depository|mortgage/i.test(desc);
  }

  function analyzeCompany(fin, sub, cik) {
    var strengths = [];
    var weaknesses = [];
    var risks = [];

    if (!fin) {
      return {
        strengths: ["暂未在 SEC EDGAR XBRL 财报库中检索到该标的的标准化美元年报（可能为 ETF、ETN、基金、新上市或非标准申报主体）"],
        weaknesses: ["缺少 SEC XBRL 标准化财务科目，无法自动对比现金流与盈利能力"],
        risks: ["信息披露口径差异：建议直接点击下方 SEC EDGAR 链接核查原始申报文件"]
      };
    }

    var p = formatPeriodText(fin);
    var isFin = isFinancialCompany(sub);
    var formLabel = (sub && sub.form10k) || "10-K";
    var nonUsd = fin.cur && fin.cur !== "USD";
    var fmtMoney = function (v, signed) {
      if (!isNum(v)) return "—";
      if (!nonUsd) return fmtUsd(v, signed);
      var abs = Math.abs(v);
      var sign = v < 0 ? "−" : (signed && v > 0 ? "+" : "");
      if (abs >= 1e9) return sign + (abs / 1e9).toFixed(2) + "B " + fin.cur;
      if (abs >= 1e6) return sign + (abs / 1e6).toFixed(1) + "M " + fin.cur;
      return sign + Math.round(abs).toLocaleString("en-US") + " " + fin.cur;
    };

    // --- 优势（仅当官方 SEC 指标明确满足条件时列出，绝不编造） ---
    if (isNum(fin.ocf) && fin.ocf > 0) {
      strengths.push("经营现金流为正：" + fmtMoney(fin.ocf, true) + "（" + p + "，主营业务实现正向现金流入）");
    }
    if (isNum(fin.fcf) && fin.fcf > 0) {
      strengths.push("自由现金流为正：" + fmtMoney(fin.fcf, true) + "（扣除资本开支 " + fmtMoney(fin.capex, false) + " 后仍实现净流入）");
    }
    if (isNum(fin.revYoY) && fin.revYoY >= 10) {
      strengths.push("营收较上期高速增长：" + fmtPct(fin.revYoY, true) + "（" + p + " 营收 " + fmtMoney(fin.rev, false) + "）");
    } else if (isNum(fin.revYoY) && fin.revYoY > 0) {
      strengths.push("营收保持正增长：" + fmtPct(fin.revYoY, true) + "（" + p + " 营收 " + fmtMoney(fin.rev, false) + "）");
    }
    if (isNum(fin.gm) && fin.gm >= 50) {
      strengths.push("毛利率处于高水平：" + fmtPct(fin.gm, false) + "（毛利 " + fmtMoney(fin.gp, false) + "）");
    } else if (isNum(fin.gm) && fin.gm >= 35) {
      strengths.push("毛利率稳健：" + fmtPct(fin.gm, false));
    }
    if (isNum(fin.nm) && fin.nm >= 15) {
      strengths.push("盈利能力突出：净利率 " + fmtPct(fin.nm, false) + "，净利润 " + fmtMoney(fin.ni, true));
    } else if (isNum(fin.ni) && fin.ni > 0) {
      strengths.push("实现正向盈利：净利润 " + fmtMoney(fin.ni, true) + (isNum(fin.nm) ? "（净利率 " + fmtPct(fin.nm, false) + "）" : ""));
    }
    if (isNum(fin.cash) && isNum(fin.liab) && fin.cash > fin.liab) {
      strengths.push("现金储备覆盖全部负债：现金 " + fmtMoney(fin.cash, false) + " > 总负债 " + fmtMoney(fin.liab, false));
    } else if (!isFin && isNum(fin.dta) && fin.dta < 35) {
      strengths.push("资产负债率较低：" + fmtPct(fin.dta, false) + "，财务结构稳健");
    }
    if (isNum(fin.rd) && isNum(fin.rev) && fin.rev > 0 && (fin.rd / fin.rev) >= 0.1 && ((isNum(fin.ni) && fin.ni > 0) || (isNum(fin.ocf) && fin.ocf > 0))) {
      strengths.push("持续保持高强度研发投入：" + fmtMoney(fin.rd, false) + "（占营收 " + fmtPct(fin.rd / fin.rev * 100, false) + "）");
    }
    if (!strengths.length) {
      strengths.push("已按 SEC XBRL 披露 " + p + " 官方财报，核心正向财务亮点暂不突出，可展开查看完整财务明细");
    }

    // --- 不足（仅由真实负向或偏弱 SEC 指标客观陈述） ---
    if (isNum(fin.ocf) && fin.ocf < 0) {
      weaknesses.push("经营现金流为负：" + fmtMoney(fin.ocf, true) + "（" + p + " 主营业务现金净流出）");
    }
    if (isNum(fin.fcf) && fin.fcf < 0) {
      weaknesses.push("自由现金流为负：" + fmtMoney(fin.fcf, true) + "（资本开支 " + fmtMoney(fin.capex, false) + " 高于经营现金流）");
    }
    if (isNum(fin.ni) && fin.ni < 0) {
      weaknesses.push("净利润录得亏损：" + fmtMoney(fin.ni, true) + (isNum(fin.nm) ? "（净利率 " + fmtPct(fin.nm, false) + "）" : ""));
    }
    if (isNum(fin.revYoY) && fin.revYoY < 0) {
      weaknesses.push("营收同比下降：" + fmtPct(fin.revYoY, true) + "（" + p + "，上期 " + fmtMoney(fin.revPrev, false) + " → 本期 " + fmtMoney(fin.rev, false) + "）");
    }
    if (isNum(fin.gm) && fin.gm < 20) {
      weaknesses.push("毛利率偏低：" + fmtPct(fin.gm, false) + "（盈利缓冲空间较薄）");
    }
    if (!isFin && isNum(fin.dta) && fin.dta >= 70) {
      weaknesses.push("资产负债率偏高：" + fmtPct(fin.dta, false) + "（总负债 " + fmtMoney(fin.liab, false) + " / 总资产 " + fmtMoney(fin.assets, false) + "）");
    }
    if (!weaknesses.length) {
      weaknesses.push("按已披露 " + p + " 核心财务指标暂未触发负现金流、亏损、营收下滑" + (isFin ? "等弱项" : "或高负债弱项"));
    }

    // --- 风险（严格陈述客观财报事实 + 引导阅读官方 SEC 10-K/20-F Item 1A） ---
    if (isNum(fin.ocf) && fin.ocf < 0) {
      risks.push("经营现金流净流出：" + p + " 净流出 " + fmtMoney(fin.ocf, true) + (isNum(fin.cash) ? "，期末现金 " + fmtMoney(fin.cash, false) : ""));
    }
    if (isNum(fin.fcf) && fin.fcf < 0 && isNum(fin.ocf) && fin.ocf > 0) {
      risks.push("资本开支（" + fmtMoney(fin.capex, false) + "）高于经营现金流，导致自由现金流为负（" + fmtMoney(fin.fcf, true) + "）");
    }
    if (isNum(fin.ni) && fin.ni < 0) {
      risks.push("盈利承压：" + p + " 录得净亏损 " + fmtMoney(fin.ni, true));
    }
    if (!isFin && isNum(fin.dta) && fin.dta >= 75) {
      risks.push("负债占比偏高：资产负债率达 " + fmtPct(fin.dta, false) + "（总负债 " + fmtMoney(fin.liab, false) + "）");
    } else if (isFin && isNum(fin.dta) && fin.dta >= 70) {
      risks.push("金融/保险类机构负债结构受业务属性影响，资产负债率 " + fmtPct(fin.dta, false) + " 不直接等同于高杠杆风险，请结合官方 " + formLabel + " 监管资本披露阅读");
    }
    if (isNum(fin.revYoY) && fin.revYoY <= -10) {
      risks.push("营收同比下降 " + fmtPct(fin.revYoY, true) + "（" + p + "，上期 " + fmtMoney(fin.revPrev, false) + " → 本期 " + fmtMoney(fin.rev, false) + "）");
    }
    if (!risks.length) {
      risks.push("按已披露核心财务指标暂未触发负现金流/亏损" + (isFin ? "" : "/高负债") + "预警，请结合官方 " + formLabel + " Item 1A 风险披露阅读");
    }

    return { strengths: strengths, weaknesses: weaknesses, risks: risks };
  }

  // ---------------------------------------------------------------- filtering & searching
  function searchUniverse(q) {
    var s = String(q || "").trim().toLowerCase();
    if (!s) return [];
    var t1 = [], t2 = [], t3 = [], t4 = [];
    var list = store.usList;
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      var sl = it.sym.toLowerCase();
      if (sl === s) t1.push(it);
      else if (sl.indexOf(s) === 0) t2.push(it);
      else if (sl.indexOf(s) > 0) t3.push(it);
      else if (it.hay.indexOf(s) >= 0) t4.push(it);
    }
    return t1.concat(t2, t3, t4).slice(0, 20);
  }

  var filterMemo = { key: "", rows: null, finRef: null };
  function filteredRows() {
    var mKey = ui.cfFilter + "|" + ui.exFilter + "|" + ui.profFilter + "|" + ui.sortBy;
    if (filterMemo.finRef === store.finRows && filterMemo.key === mKey && filterMemo.rows) {
      return filterMemo.rows;
    }
    var out = store.finRows.filter(function (r) {
      if (ui.cfFilter === "ocf_pos" && !(isNum(r.ocf) && r.ocf > 0)) return false;
      if (ui.cfFilter === "ocf_neg" && !(isNum(r.ocf) && r.ocf < 0)) return false;
      if (ui.cfFilter === "fcf_pos" && !(isNum(r.fcf) && r.fcf > 0)) return false;
      if (ui.cfFilter === "fcf_neg" && !(isNum(r.fcf) && r.fcf < 0)) return false;
      if (ui.exFilter !== "all" && r.ex !== ui.exFilter) return false;
      if (ui.profFilter === "ni_pos" && !(isNum(r.ni) && r.ni > 0)) return false;
      if (ui.profFilter === "ni_neg" && !(isNum(r.ni) && r.ni < 0)) return false;
      if (ui.profFilter === "rev_up" && !(isNum(r.revYoY) && r.revYoY > 0)) return false;
      return true;
    });

    var key, dir;
    if (ui.sortBy === "ocf_asc") { key = "ocf"; dir = 1; }
    else if (ui.sortBy === "fcf_desc") { key = "fcf"; dir = -1; }
    else if (ui.sortBy === "fcf_asc") { key = "fcf"; dir = 1; }
    else if (ui.sortBy === "rev_desc") { key = "rev"; dir = -1; }
    else if (ui.sortBy === "yoy_desc") { key = "revYoY"; dir = -1; }
    else { key = "ocf"; dir = -1; }

    // 按 CIK 去重多类股（如 GOOG / GOOGL、BRK.A / BRK.B），优先保留无点号/主类代码
    function sharePriority(sym) {
      if (sym === "GOOGL" || sym === "BRK.B") return 0;
      if (sym.indexOf(".") < 0 && sym.indexOf("-") < 0) return 1;
      return 2;
    }
    out.sort(function (a, b) {
      var av = a[key], bv = b[key];
      var an = isNum(av), bn = isNum(bv);
      if (an !== bn) return an ? -1 : 1;
      if (!an) return a.sym.localeCompare(b.sym);
      var diff = (av - bv) * dir;
      if (diff !== 0) return diff;
      var pa = sharePriority(a.sym), pb = sharePriority(b.sym);
      if (pa !== pb) return pa - pb;
      return a.sym.localeCompare(b.sym);
    });

    var seenCik = {};
    var deduped = [];
    for (var i = 0; i < out.length; i++) {
      var r = out[i];
      if (r.cik) {
        if (seenCik[r.cik]) continue;
        seenCik[r.cik] = true;
      }
      deduped.push(r);
    }
    filterMemo.finRef = store.finRows;
    filterMemo.key = mKey;
    filterMemo.rows = deduped;
    return deduped;
  }

  // ---------------------------------------------------------------- navigation to stock detail
  function openStockDetail(sym) {
    var item = store.usBySym[sym];
    var displayName = item ? (item.zh || item.en || sym) : sym;
    // [FIX-H3] 透传交易所代码 item.ex，避免 openPreview 缺失交易所拼出 ":SYMBOL" 导致 TradingView 全部失效
    var ex = item && item.ex ? item.ex : "";
    if (window.StockDash && window.StockDash.state) {
      window.StockDash.state.stockSub = "market";
    }
    if (window.StockDashHooks && window.StockDashHooks.openPreview) {
      window.StockDashHooks.openPreview(sym, displayName, ex);
    }
  }

  // ---------------------------------------------------------------- rendering
  function cfBadgeHtml(label, val, missingText, cur) {
    var fmt = function (v) {
      if (!cur || cur === "USD") return fmtUsd(v, true);
      var abs = Math.abs(v), sign = v < 0 ? "−" : (v > 0 ? "+" : "");
      if (abs >= 1e9) return sign + (abs / 1e9).toFixed(2) + "B " + cur;
      if (abs >= 1e6) return sign + (abs / 1e6).toFixed(1) + "M " + cur;
      return sign + Math.round(abs).toLocaleString("en-US") + " " + cur;
    };
    if (!isNum(val)) {
      return '<div class="sc-cf-item sc-cf-na">' +
        '<div class="sc-cf-lbl">' + esc(label) + '</div>' +
        '<div class="sc-cf-val muted">' + esc(missingText) + '</div>' +
      '</div>';
    }
    var cls = val > 0 ? "sc-cf-pos" : val < 0 ? "sc-cf-neg" : "sc-cf-na";
    var pill = val > 0 ? '<span class="sc-pill sc-pill-pos">为正</span>' : val < 0 ? '<span class="sc-pill sc-pill-neg">为负</span>' : '<span class="sc-pill">持平</span>';
    return '<div class="sc-cf-item ' + cls + '">' +
      '<div class="sc-cf-lbl">' + esc(label) + ' ' + pill + '</div>' +
      '<div class="sc-cf-val num">' + esc(fmt(val)) + '</div>' +
    '</div>';
  }

  function renderCard(sym) {
    var item = store.usBySym[sym] || { sym: sym, zh: "", en: "", ex: "" };
    var fin = getFin(sym);
    var cik = lookupCik(sym);
    var sub = cik ? store.subs[cik] : null;
    var note = getConfigNote(sym);
    var expanded = !!ui.expandedCards[sym];
    var analysis = analyzeCompany(fin, sub, cik);

    var titleMain = item.zh || (sub && sub.entityName) || item.en || sym;
    var titleSub = item.zh && (item.en || (sub && sub.entityName)) ? (item.en || sub.entityName) : "";
    var ex = (fin && fin.ex) || item.ex || "US";
    var periodText = formatPeriodText(fin) + (fin && fin.bsEnd && fin.end && fin.bsEnd !== fin.end ? " · 资产负债表截至 " + fin.bsEnd : "");

    // 主营业务（严格来自 SEC EDGAR SIC 官方分类 + 本地已核验简注，零编造）
    var bizHtml = "";
    if (sub && sub.status === "ok" && sub.sicDesc) {
      bizHtml = esc(sub.sicDesc) + (sub.sic ? ' <span class="muted">（SEC SIC ' + esc(sub.sic) + "）</span>" : "");
      if (note) bizHtml = '<strong>' + esc(note) + '</strong><span class="muted">（看板摘要）</span> · ' + bizHtml;
    } else if (sub && sub.status === "loading") {
      bizHtml = (note ? '<strong>' + esc(note) + '</strong><span class="muted">（看板摘要）</span> · ' : "") + '<span class="muted">正在从 SEC EDGAR 获取官方 SIC 行业分类…</span>';
    } else if (sub && sub.status === "ok") {
      // SEC 已成功返回，但该申报主体确实没有 SIC 分类
      bizHtml = (note ? '<strong>' + esc(note) + '</strong><span class="muted">（看板摘要）</span> · ' : "") +
        '<span class="muted">SEC EDGAR 暂无该标的 SIC 行业分类披露（可能为 ETF、ETN、基金或非标准申报主体）</span>';
    } else {
      // 请求失败、尚未返回或没有 CIK：不能据此说「暂无披露」；本地没有 SIC 数据，如实说明
      var why = !cik ? "未找到该公司的 SEC CIK" : (sub && sub.status === "err" ? "浏览器直连 SEC EDGAR 失败" : "尚未取得 SEC 返回结果");
      bizHtml = (note ? '<strong>' + esc(note) + '</strong><span class="muted">（看板摘要）</span> · ' : "") +
        '<span class="muted">SEC 行业分类暂时无法获取（' + esc(why) + '；本地暂无 SIC 数据）' +
        (cik ? ' <a href="' + esc(cikUrl(cik)) + '" target="_blank" rel="noopener noreferrer">在 SEC EDGAR 查看 ↗</a>' : "") + '</span>';
    }

    var cur = (fin && fin.cur) || "USD";
    var secHref = (sub && sub.url10k) ? sub.url10k : cikUrl(cik);
    var secLinkText = (sub && sub.url10k)
      ? ("SEC 官方 " + (sub.form10k || "10-K") + (sub.filingDate10k ? "（" + sub.filingDate10k + "）" : "") + " ↗")
      : (cik ? ("SEC EDGAR（CIK " + cik + "）↗") : "SEC EDGAR 检索 ↗");

    // 折叠态：每个维度只展示第 1 条核心事实 + 剩余条数提示；展开态：展示全部明细 + 财务指标网格
    function dimRow(kind, label, list) {
      if (!expanded) {
        var extra = list.length > 1 ? ' <span class="sc-more-badge">+' + (list.length - 1) + '</span>' : "";
        return '<div class="sc-dim sc-dim-' + kind + '">' +
          '<span class="sc-dim-tag">' + label + '</span>' +
          '<span class="sc-dim-txt">' + esc(list[0]) + extra + '</span>' +
        '</div>';
      }
      return '<div class="sc-dim sc-dim-' + kind + ' sc-dim-full">' +
        '<div class="sc-dim-tag">' + label + '</div>' +
        '<ul class="sc-dim-ul">' + list.map(function (t) { return '<li>' + esc(t) + '</li>'; }).join("") + '</ul>' +
      '</div>';
    }

    var metricsHtml = "";
    if (expanded && fin) {
      var fmtM = function (v, signed) {
        if (!isNum(v)) return "—";
        if (cur === "USD") return fmtUsd(v, signed);
        var abs = Math.abs(v), sign = v < 0 ? "−" : (signed && v > 0 ? "+" : "");
        if (abs >= 1e9) return sign + (abs / 1e9).toFixed(2) + "B " + cur;
        if (abs >= 1e6) return sign + (abs / 1e6).toFixed(1) + "M " + cur;
        if (abs >= 1e3) return sign + (abs / 1e3).toFixed(0) + "K " + cur;
        return sign + Math.round(abs).toLocaleString("en-US") + " " + cur;
      };
      var items = [
        ["营业收入", fmtM(fin.rev, false)],
        ["营收同比", fmtPct(fin.revYoY, true)],
        ["净利润", fmtM(fin.ni, true)],
        ["毛利率", fmtPct(fin.gm, false)],
        ["净利率", fmtPct(fin.nm, false)],
        ["资本开支", fmtM(fin.capex, false)],
        ["现金及等价物", fmtM(fin.cash, false)],
        ["总资产", fmtM(fin.assets, false)],
        ["总负债", fmtM(fin.liab, false)],
        ["资产负债率", fmtPct(fin.dta, false)],
        ["研发费用", fmtM(fin.rd, false)],
        ["财年截止", fin.end || fin.period || "—"]
      ];
      metricsHtml = '<div class="sc-metrics">' + items.map(function (kv) {
        return '<div class="sc-m"><div class="sc-m-k">' + kv[0] + '</div><div class="sc-m-v num">' + esc(kv[1]) + '</div></div>';
      }).join("") + '</div>';
    }

    var riskLinkHtml = expanded
      ? '<div class="sc-risk-link" data-sc-stop="1"><a href="' + esc(safeUrl(secHref)) + '" target="_blank" rel="noopener noreferrer">查看 ' + esc(secLinkText) + '（含 Item 1A 官方风险因素）</a></div>'
      : "";

    return '<article class="sc-card' + (expanded ? " is-expanded" : "") + '" data-sc-open="' + esc(sym) + '">' +
      '<div class="sc-card-hd">' +
        '<div class="sc-card-id">' +
          '<div class="sc-card-title-row">' +
            '<span class="sc-sym">' + esc(sym) + '</span>' +
            '<span class="sc-ex">' + esc(ex) + '</span>' +
            (cik ? '<span class="sc-cik muted">CIK ' + esc(cik) + '</span>' : '') +
          '</div>' +
          '<div class="sc-name">' + esc(titleMain) + (titleSub ? ' <span class="sc-name-en">' + esc(titleSub) + '</span>' : '') + '</div>' +
        '</div>' +
        '<button type="button" class="sc-del" data-sc-del="' + esc(sym) + '" data-sc-stop="1" aria-label="删除 ' + esc(sym) + ' 卡片" title="删除卡片（可随时重新添加）">×</button>' +
      '</div>' +

      '<div class="sc-biz' + (expanded ? " is-full" : "") + '">' +
        '<span class="sc-biz-lbl">行业分类（SEC SIC）</span>' +
        '<span class="sc-biz-val">' + bizHtml + '</span>' +
      '</div>' +

      '<div class="sc-cf-box">' +
        cfBadgeHtml("经营现金流 OCF", fin ? fin.ocf : null, "暂无 SEC XBRL 披露", cur) +
        cfBadgeHtml("自由现金流 FCF", fin ? fin.fcf : null, fin && isNum(fin.ocf) ? "暂缺资本开支数据" : "暂无 SEC XBRL 披露", cur) +
      '</div>' +

      '<div class="sc-dims">' +
        dimRow("pos", "优势", analysis.strengths) +
        dimRow("neg", "不足", analysis.weaknesses) +
        dimRow("risk", "风险", analysis.risks) +
      '</div>' +

      metricsHtml +
      riskLinkHtml +

      '<div class="sc-card-ft">' +
        '<button type="button" class="sc-toggle" data-sc-toggle="' + esc(sym) + '" data-sc-stop="1" aria-expanded="' + expanded + '">' +
          (expanded ? "收起详细指标 ▴" : "展开详细指标与完整分析 ▾") +
        '</button>' +
        '<button type="button" class="sc-open-hint" data-sc-open="' + esc(sym) + '" aria-label="查看 ' + esc(sym) + ' 详情">看详情 →</button>' +
      '</div>' +

      '<div class="sc-src" data-sc-stop="1">' +
        '<span>口径：' + esc(periodText) + ' · 来源：SEC EDGAR 官方财报与申报</span>' +
        '<a href="' + esc(safeUrl(secHref)) + '" target="_blank" rel="noopener noreferrer">' + esc(secLinkText) + '</a>' +
      '</div>' +
    '</article>';
  }

  function renderSearchDrop() {
    if (!ui.searchOpen || !ui.query.trim()) return "";
    var matches = searchUniverse(ui.query);
    if (!matches.length) {
      return '<div class="sc-drop"><div class="sc-drop-empty muted">未在全美股 ' + store.usList.length.toLocaleString("en-US") + ' 家公司中找到匹配标的，请尝试输入美股代码（如 MSFT、RIVN、PLTR）。</div></div>';
    }
    return '<div class="sc-drop">' + matches.map(function (it) {
      var fin = store.finBySym[it.sym];
      var added = hasCard(it.sym);
      var cfPreview = fin && isNum(fin.ocf)
        ? ('<span class="sc-drop-cf ' + (fin.ocf > 0 ? "up" : fin.ocf < 0 ? "down" : "muted") + '">OCF ' + esc(fmtUsd(fin.ocf, true)) + '</span>')
        : '<span class="sc-drop-cf muted">无 XBRL 索引</span>';
      return '<div class="sc-drop-item">' +
        '<div class="sc-drop-info">' +
          '<span class="sc-sym">' + esc(it.sym) + '</span>' +
          '<span class="sc-ex">' + esc(it.ex) + '</span>' +
          '<span class="sc-drop-name">' + esc(it.zh || it.en) + (it.zh && it.en ? ' · ' + esc(it.en) : '') + '</span>' +
          cfPreview +
        '</div>' +
        (added
          ? '<span class="sc-added-tag">✓ 已在看板</span>'
          : '<button type="button" class="btn sc-add-btn" data-sc-add="' + esc(it.sym) + '">+ 添加卡片</button>') +
      '</div>';
    }).join("") + '</div>';
  }

  function renderFilterResults(rows) {
    var total = rows.length;
    var covered = store.dedupCounts ? store.dedupCounts.covered : (store.meta ? store.meta.coveredCount : 0);
    var header = '<div class="sc-res-bar">' +
      '<div class="sc-res-summary">符合条件 <strong>' + total.toLocaleString("en-US") + '</strong> 家美股' +
        '<span class="muted">（全美股 ' + (store.meta && store.meta.universeUsCount ? store.meta.universeUsCount.toLocaleString("en-US") : (store.usList && store.usList.length ? store.usList.length.toLocaleString("en-US") : "—")) + ' 家，其中 ' + (covered ? covered.toLocaleString("en-US") : "—") + ' 家含 SEC 官方财报）</span>' +
      '</div>' +
      '<div class="sc-res-actions">' +
        (total > 0 ? '<button type="button" class="btn" data-sc-batch="6">+ 批量添加前 6 家</button>' : '') +
        '<button type="button" class="btn" data-sc-res-toggle="1" aria-expanded="' + ui.resultsOpen + '">' + (ui.resultsOpen ? "收起筛选列表 ▴" : "展开筛选列表 ▾") + '</button>' +
      '</div>' +
    '</div>';

    if (!ui.resultsOpen) return '<div class="sc-res-wrap">' + header + '</div>';
    if (!total) {
      return '<div class="sc-res-wrap">' + header + '<p class="muted" style="margin:10px 0 0">当前筛选条件下暂无匹配公司，请放宽筛选条件。</p></div>';
    }
    var slice = rows.slice(0, ui.resultsLimit);
    var listHtml = '<div class="sc-res-list">' + slice.map(function (r) {
      var it = store.usBySym[r.sym] || {};
      var added = hasCard(r.sym);
      return '<div class="sc-res-row">' +
        '<div class="sc-res-main">' +
          '<span class="sc-sym">' + esc(r.sym) + '</span>' +
          '<span class="sc-ex">' + esc(r.ex) + '</span>' +
          '<span class="sc-res-name">' + esc(it.zh || it.en || r.sym) + '</span>' +
        '</div>' +
        '<div class="sc-res-nums num">' +
          '<span class="' + (isNum(r.ocf) ? (r.ocf > 0 ? "up" : r.ocf < 0 ? "down" : "") : "muted") + '">OCF ' + esc(fmtUsd(r.ocf, true)) + '</span>' +
          '<span class="' + (isNum(r.fcf) ? (r.fcf > 0 ? "up" : r.fcf < 0 ? "down" : "") : "muted") + '">FCF ' + esc(fmtUsd(r.fcf, true)) + '</span>' +
          '<span class="muted">营收 ' + esc(fmtUsd(r.rev, false)) + '</span>' +
        '</div>' +
        '<div class="sc-res-act">' +
          (added
            ? '<span class="sc-added-tag">✓ 已添加</span>'
            : '<button type="button" class="btn sc-add-btn" data-sc-add="' + esc(r.sym) + '">+ 添加卡片</button>') +
        '</div>' +
      '</div>';
    }).join("") + '</div>';

    var moreBtn = total > ui.resultsLimit
      ? '<div class="sc-res-more"><button type="button" class="btn" data-sc-more="1">显示更多（已显示 ' + slice.length + ' / ' + total.toLocaleString("en-US") + '）</button></div>'
      : "";

    return '<div class="sc-res-wrap">' + header + listHtml + moreBtn + '</div>';
  }

  function renderHtml() {
    if (store.error) {
      return '<div class="card"><div class="card-body"><p class="down">公司筛选数据加载失败：' + esc(store.error) + '</p>' +
        '<button type="button" class="btn" data-sc-retry="1">重试加载</button></div></div>';
    }
    if (!store.loaded) {
      return '<div class="section-head"><h2 class="stock-title">美股公司筛选 <span class="n">覆盖全美股 · SEC EDGAR 官方财报</span></h2></div>' +
        '<div class="card"><div class="card-body"><p class="muted">正在加载全美股名单与 SEC EDGAR 官方现金流/财务索引…</p></div></div>';
    }

    var cards = loadCards();
    var rows = filteredRows();
    var m = store.meta || {};
    var dc = store.dedupCounts || {};

    var cfPills = [
      ["all", "全部"],
      ["ocf_pos", "经营现金流为正 (" + (dc.ocfPos != null ? dc.ocfPos : (m.ocfPositiveCount || 0)) + ")"],
      ["ocf_neg", "经营现金流为负 (" + (dc.ocfNeg != null ? dc.ocfNeg : (m.ocfNegativeCount || 0)) + ")"],
      ["fcf_pos", "自由现金流为正 (" + (dc.fcfPos != null ? dc.fcfPos : (m.fcfPositiveCount || 0)) + ")"],
      ["fcf_neg", "自由现金流为负 (" + (dc.fcfNeg != null ? dc.fcfNeg : (m.fcfNegativeCount || 0)) + ")"]
    ];

    var advHtml = ui.advOpen ? (
      '<div class="sc-adv-panel">' +
        '<div class="sc-adv-group">' +
          '<span class="sc-adv-lbl">交易所</span>' +
          '<div class="sc-pills" role="group" aria-label="按交易所筛选">' +
            [["all", "全部"], ["NASDAQ", "NASDAQ"], ["NYSE", "NYSE"], ["AMEX", "AMEX"]].map(function (p) {
              var on = ui.exFilter === p[0];
              return '<button type="button" class="btn' + (on ? " is-active" : "") + '" data-sc-ex="' + p[0] + '" aria-pressed="' + on + '">' + p[1] + '</button>';
            }).join("") +
          '</div>' +
        '</div>' +
        '<div class="sc-adv-group">' +
          '<span class="sc-adv-lbl">盈利与成长</span>' +
          '<div class="sc-pills" role="group" aria-label="按盈利与成长筛选">' +
            [["all", "全部"], ["ni_pos", "净利润为正"], ["ni_neg", "净利润亏损"], ["rev_up", "营收正增长"]].map(function (p) {
              var on = ui.profFilter === p[0];
              return '<button type="button" class="btn' + (on ? " is-active" : "") + '" data-sc-prof="' + p[0] + '" aria-pressed="' + on + '">' + p[1] + '</button>';
            }).join("") +
          '</div>' +
        '</div>' +
        '<div class="sc-adv-group">' +
          '<span class="sc-adv-lbl">排序方式</span>' +
          '<select class="sc-select" data-sc-sort="1" aria-label="排序方式">' +
            '<option value="ocf_desc"' + (ui.sortBy === "ocf_desc" ? " selected" : "") + '>经营现金流 高→低</option>' +
            '<option value="ocf_asc"' + (ui.sortBy === "ocf_asc" ? " selected" : "") + '>经营现金流 低→高（负现金流优先）</option>' +
            '<option value="fcf_desc"' + (ui.sortBy === "fcf_desc" ? " selected" : "") + '>自由现金流 高→低</option>' +
            '<option value="fcf_asc"' + (ui.sortBy === "fcf_asc" ? " selected" : "") + '>自由现金流 低→高（负现金流优先）</option>' +
            '<option value="rev_desc"' + (ui.sortBy === "rev_desc" ? " selected" : "") + '>营业收入 高→低</option>' +
            '<option value="yoy_desc"' + (ui.sortBy === "yoy_desc" ? " selected" : "") + '>营收同比增速 高→低</option>' +
          '</select>' +
        '</div>' +
      '</div>'
    ) : "";

    var boardHtml = cards.length
      ? ('<div class="sc-grid">' + cards.map(renderCard).join("") + '</div>')
      : ('<div class="sc-empty card"><div class="card-body">' +
          '<p style="margin:0 0 8px"><strong>当前看板暂无公司卡片</strong></p>' +
          '<p class="muted" style="margin:0 0 12px">你可以在上方搜索全美股任意代码/名称添加卡片，或从现金流筛选结果中批量加入（已删除的公司随时可重新添加）。</p>' +
          '<button type="button" class="btn" data-sc-reset-default="1">恢复默认 5 家（NVDA / INTC / ORCL / TSLA / AAPL）</button>' +
        '</div></div>');

    return '<div class="section-head sc-head">' +
        '<h2 class="stock-title">美股公司筛选 <span class="n">覆盖全美股 ' + (m.universeUsCount || store.usList.length).toLocaleString("en-US") + ' 家 · 数据源自 SEC EDGAR</span></h2>' +
      '</div>' +

      '<section class="card sc-panel"><div class="card-body">' +
        '<div class="sc-search-wrap">' +
          '<input id="sc-search-input" class="sc-search-input" type="search" autocomplete="off" spellcheck="false" aria-label="搜索全美股公司代码或名称并添加卡片" placeholder="搜索全美股 ' + (m.universeUsCount || store.usList.length).toLocaleString("en-US") + ' 家公司代码或名称（如 MSFT、RIVN、PLTR、英伟达）并添加卡片…" value="' + esc(ui.query) + '">' +
          renderSearchDrop() +
        '</div>' +

        '<div class="sc-filter-bar">' +
          '<div class="sc-pills sc-cf-pills" role="group" aria-label="按现金流筛选">' +
            cfPills.map(function (p) {
              var on = ui.cfFilter === p[0];
              return '<button type="button" class="btn' + (on ? " is-active" : "") + '" data-sc-cf="' + p[0] + '" aria-pressed="' + on + '">' + p[1] + '</button>';
            }).join("") +
          '</div>' +
          '<button type="button" class="btn sc-adv-btn" data-sc-adv="1" aria-expanded="' + ui.advOpen + '">' + (ui.advOpen ? "收起筛选 ▴" : "高级筛选 ▾") + '</button>' +
        '</div>' +

        advHtml +
        renderFilterResults(rows) +
      '</div></section>' +

      '<div class="sc-board-hd">' +
        '<div class="sc-board-title">已选公司卡片 <span class="muted">（' + cards.length + ' 家 · 点击卡片进入个股详情）</span></div>' +
        '<div class="sc-board-acts">' +
          (cards.length ? '<button type="button" class="btn" data-sc-clear-all="1">清空全部</button>' : '') +
        '</div>' +
      '</div>' +

      boardHtml +

      '<p class="note sc-footnote">数据来源声明：全美股证券名单来自 NASDAQ Trader（NASDAQ / NYSE / AMEX' + (m.universeUpdatedAt ? '，同步于 ' + esc(String(m.universeUpdatedAt).slice(0, 10)) : '') + '）；所有现金流、营收、利润、资产负债等财务数据均直接提取自美国证监会 <a href="' + esc(safeUrl(m.sourceUrl || "https://www.sec.gov/edgar/sec-api-documentation")) + '" target="_blank" rel="noopener noreferrer">SEC EDGAR 官方 XBRL 接口 ↗</a>（' + esc((m.periods || []).join(" / ")) + (m.updatedAt ? '；索引同步于 ' + esc(String(m.updatedAt).replace("T", " ").replace("Z", " UTC")) : '') + '）；主营业务分类与 10-K/20-F 原文链接按需直连 SEC EDGAR Submissions 接口获取。优劣势与风险要点均由已披露财务指标客观计算得出，绝无杜撰；仅供参考，不构成投资建议。</p>';
  }

  // [FIX-H2] 原先 redraw() 与 bindHost() 未校验当前 Tab，在途 SEC 请求返回或事件冒泡会直接覆写其他 Tab 的 #app
  function isScreenerActive() {
    var SD = window.StockDash;
    return !!(SD && SD.state && SD.state.tab === "screener");
  }

  function redraw() {
    if (!ui.host || !isScreenerActive()) return;
    var activeId = document.activeElement && document.activeElement.id;
    var selStart = activeId === "sc-search-input" ? document.activeElement.selectionStart : null;
    ui.host.innerHTML = renderHtml();
    if (activeId === "sc-search-input") {
      var inp = ui.host.querySelector("#sc-search-input");
      if (inp) {
        inp.focus();
        try { if (selStart !== null) inp.setSelectionRange(selStart, selStart); } catch (e) {}
      }
    }
  }

  function bindHost(host) {
    if (host._scBound) return;
    host._scBound = true;

    var scInputTimer = null;
    var scComposing = false;
    function refreshDrop() {
      var wrap = host.querySelector(".sc-search-wrap");
      if (!wrap) return;
      var old = wrap.querySelector(".sc-drop");
      if (old) old.remove();
      var html = renderSearchDrop();
      if (html) wrap.insertAdjacentHTML("beforeend", html);
    }

    host.addEventListener("compositionstart", function (e) {
      if (e.target && e.target.id === "sc-search-input") scComposing = true;
    });
    host.addEventListener("compositionend", function (e) {
      if (!isScreenerActive()) return;
      if (e.target && e.target.id === "sc-search-input") {
        scComposing = false;
        ui.query = e.target.value;
        ui.searchOpen = true;
        if (scInputTimer) { clearTimeout(scInputTimer); scInputTimer = null; }
        refreshDrop();
      }
    });
    host.addEventListener("input", function (e) {
      if (!isScreenerActive()) return;
      if (e.target && e.target.id === "sc-search-input") {
        ui.query = e.target.value;
        ui.searchOpen = true;
        if (scComposing) return;
        if (scInputTimer) clearTimeout(scInputTimer);
        if (!ui.query.trim()) { scInputTimer = null; refreshDrop(); return; }
        scInputTimer = setTimeout(function () {
          scInputTimer = null;
          if (isScreenerActive()) refreshDrop();
        }, 130);
      }
    });

    host.addEventListener("focusin", function (e) {
      if (!isScreenerActive()) return;
      if (e.target && e.target.id === "sc-search-input" && ui.query.trim()) {
        ui.searchOpen = true;
        var wrap = host.querySelector(".sc-search-wrap");
        if (wrap && !wrap.querySelector(".sc-drop")) {
          var html = renderSearchDrop();
          if (html) wrap.insertAdjacentHTML("beforeend", html);
        }
      }
    });

    host.addEventListener("change", function (e) {
      if (!isScreenerActive()) return;
      var sel = e.target && e.target.closest("[data-sc-sort]");
      if (sel) {
        ui.sortBy = sel.value;
        ui.resultsOpen = true;
        ui.resultsLimit = 12;
        redraw();
      }
    });

    host.addEventListener("click", function (e) {
      if (!isScreenerActive()) return;
      var t = e.target;

      var delBtn = t.closest("[data-sc-del]");
      if (delBtn) {
        e.stopPropagation();
        removeCard(delBtn.getAttribute("data-sc-del"));
        return;
      }

      var togBtn = t.closest("[data-sc-toggle]");
      if (togBtn) {
        e.stopPropagation();
        var sym = togBtn.getAttribute("data-sc-toggle");
        ui.expandedCards[sym] = !ui.expandedCards[sym];
        var cardEl = togBtn.closest(".sc-card");
        if (cardEl && cardEl.parentNode) {
          var tmp = document.createElement("div");
          tmp.innerHTML = renderCard(sym);
          if (tmp.firstElementChild) {
            var nextCard = tmp.firstElementChild;
            cardEl.parentNode.replaceChild(nextCard, cardEl);
            var nextTog = nextCard.querySelector ? nextCard.querySelector("[data-sc-toggle]") : null;
            if (nextTog && nextTog.focus) try { nextTog.focus({ preventScroll: true }); } catch (err) {}
            return;
          }
        }
        redraw();
        return;
      }

      var addBtn = t.closest("[data-sc-add]");
      if (addBtn) {
        e.stopPropagation();
        var asym = addBtn.getAttribute("data-sc-add");
        if (addBtn.closest(".sc-drop")) {
          ui.searchOpen = false;
          ui.query = "";
        }
        addCard(asym);
        return;
      }

      if (t.closest("[data-sc-stop]")) {
        e.stopPropagation();
        return;
      }

      var cfBtn = t.closest("[data-sc-cf]");
      if (cfBtn) {
        ui.cfFilter = cfBtn.getAttribute("data-sc-cf");
        if (ui.cfFilter === "ocf_neg") ui.sortBy = "ocf_asc";
        else if (ui.cfFilter === "fcf_neg") ui.sortBy = "fcf_asc";
        else if (ui.cfFilter === "fcf_pos") ui.sortBy = "fcf_desc";
        else if (ui.cfFilter === "ocf_pos" || ui.cfFilter === "all") ui.sortBy = "ocf_desc";
        ui.resultsOpen = ui.cfFilter !== "all" || ui.exFilter !== "all" || ui.profFilter !== "all";
        ui.resultsLimit = 12;
        redraw();
        return;
      }

      var exBtn = t.closest("[data-sc-ex]");
      if (exBtn) {
        ui.exFilter = exBtn.getAttribute("data-sc-ex");
        ui.resultsOpen = true;
        ui.resultsLimit = 12;
        redraw();
        return;
      }

      var profBtn = t.closest("[data-sc-prof]");
      if (profBtn) {
        ui.profFilter = profBtn.getAttribute("data-sc-prof");
        ui.resultsOpen = true;
        ui.resultsLimit = 12;
        redraw();
        return;
      }

      if (t.closest("[data-sc-adv]")) {
        ui.advOpen = !ui.advOpen;
        redraw();
        return;
      }

      if (t.closest("[data-sc-res-toggle]")) {
        ui.resultsOpen = !ui.resultsOpen;
        redraw();
        return;
      }

      if (t.closest("[data-sc-more]")) {
        ui.resultsLimit += 20;
        redraw();
        return;
      }

      var batchBtn = t.closest("[data-sc-batch]");
      if (batchBtn) {
        var n = parseInt(batchBtn.getAttribute("data-sc-batch"), 10) || 6;
        var rows = filteredRows();
        var added = 0;
        var list = loadCards();
        var usedCik = {};
        list.forEach(function (s) { var ck = lookupCik(s); if (ck) usedCik[ck] = true; });
        for (var i = 0; i < rows.length && added < n; i++) {
          var sym = rows[i].sym;
          var ck = rows[i].cik || lookupCik(sym);
          if (list.indexOf(sym) < 0 && (!ck || !usedCik[ck])) {
            list.unshift(sym);
            if (ck) usedCik[ck] = true;
            enrichCard(sym);
            added++;
          }
        }
        ui.cards = list;
        saveCards();
        redraw();
        return;
      }

      if (t.closest("[data-sc-clear-all]")) {
        if (!window.confirm("确定清空当前所有筛选公司卡片吗？（清空后可随时重新搜索添加）")) return;
        ui.cards = [];
        ui.expandedCards = {};
        saveCards();
        redraw();
        return;
      }

      if (t.closest("[data-sc-reset-default]")) {
        ui.cards = DEFAULT_CARDS.slice();
        saveCards();
        ui.cards.forEach(enrichCard);
        redraw();
        return;
      }

      if (t.closest("[data-sc-retry]")) {
        store.error = null;
        store.loaded = false;
        store.loading = false;
        ensureData();
        redraw();
        return;
      }

      // 点击卡片主体或「看详情」按钮 -> 跳转到「个股研究」详情页
      var card = t.closest("[data-sc-open]");
      if (card) {
        openStockDetail(card.getAttribute("data-sc-open"));
        return;
      }
    });

    if (!window._scDocClickBound) {
      window._scDocClickBound = true;
      document.addEventListener("click", function (e) {
        if (!ui.searchOpen || !isScreenerActive() || !ui.host) return;
        var target = e.target;
        if (target && target.closest && target.closest(".sc-search-wrap")) return;
        ui.searchOpen = false;
        var drop = ui.host.querySelector(".sc-drop");
        if (drop) drop.remove();
      });
    }

    host.addEventListener("keydown", function (e) {
      if (!isScreenerActive()) return;
      if (e.key === "Escape" && e.target && e.target.id === "sc-search-input") {
        if (ui.searchOpen) {
          e.preventDefault();
          ui.searchOpen = false;
          var drop = host.querySelector(".sc-drop");
          if (drop) drop.remove();
        }
        e.target.blur();
        return;
      }
      if (e.key === "Enter" && e.target && e.target.id === "sc-search-input") {
        if (scComposing || e.isComposing) return;
        var matches = searchUniverse(ui.query);
        if (matches.length) {
          e.preventDefault();
          ui.searchOpen = false;
          ui.query = "";
          if (!addCard(matches[0].sym)) redraw();
        }
        return;
      }
    });
  }

  // ---------------------------------------------------------------- hook registration
  window.StockDashHooks = window.StockDashHooks || {};
  window.StockDashHooks.renderScreener = function (appEl) {
    ui.host = appEl;
    bindHost(appEl);
    appEl.innerHTML = renderHtml();
    if (!store.loaded && !store.loading) ensureData();
    else if (store.loaded) loadCards().forEach(enrichCard);
  };
})();
