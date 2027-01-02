/* 个股研究笔记与交易计划（仅保存在本地 localStorage，支持跨设备配置码同步、今日关注目标/止损预警与 K 线叠加） */
(function () {
  "use strict";

  var STORE_KEY = "stockdash.notes.v1";
  var STANCES = [
    { id: "bull", label: "重点看多", cls: "nt-st-bull" },
    { id: "hold", label: "持有观察", cls: "nt-st-hold" },
    { id: "watch", label: "等待买点", cls: "nt-st-watch" },
    { id: "avoid", label: "谨慎回避", cls: "nt-st-avoid" }
  ];
  var STANCE_MAP = {};
  STANCES.forEach(function (x) { STANCE_MAP[x.id] = x; });

  function esc(s) {
    return String(s === null || s === undefined ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function isNum(v) { return typeof v === "number" && isFinite(v); }
  function normTicker(t) {
    var s = String(t || "").trim().toUpperCase();
    if (!s || !/^[A-Z0-9][A-Z0-9.\-]{0,15}$/.test(s)) return "";
    var hk = /^0*(\d+)\.HK$/.exec(s);
    if (hk) {
      var digits = hk[1];
      while (digits.length < 4) digits = "0" + digits;
      return digits + ".HK";
    }
    return s;
  }
  function inferCurrency(ticker, cur) {
    if (cur) return String(cur).toUpperCase();
    var t = normTicker(ticker);
    if (/\.K[SQ]$/.test(t)) return "KRW";
    if (/\.HK$/.test(t)) return "HKD";
    if (/\.(SS|SZ|BJ)$/.test(t)) return "CNY";
    return "USD";
  }
  function curPrefix(cur) {
    return cur === "HKD" ? "HK$" : cur === "KRW" ? "₩" : cur === "CNY" ? "¥" : "$";
  }
  function fmtPrice(v, cur) {
    if (!isNum(v)) return "—";
    if (cur === "KRW") return "₩" + Math.round(v).toLocaleString("en-US");
    var dec = Math.abs(v) < 1 ? 3 : 2;
    return curPrefix(cur) + v.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec });
  }
  function fmtPct(v) {
    if (!isNum(v)) return "—";
    return (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(1) + "%";
  }
  function todayYmd() {
    var SD = window.StockDash;
    if (SD && typeof SD.bjToday === "function") return SD.bjToday();
    try {
      var s = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit"
      }).format(new Date());
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    } catch (e) {}
    return new Date().toISOString().slice(0, 10);
  }

  // ------------------------------------------------------------ storage
  var notes = {};

  function sanitizeNote(raw, fallbackTicker) {
    if (!raw || typeof raw !== "object") return null;
    var stance = typeof raw.stance === "string" && STANCE_MAP[raw.stance] ? raw.stance : "";
    var tp = raw.targetPrice !== undefined && raw.targetPrice !== null && raw.targetPrice !== "" ? Number(raw.targetPrice) : null;
    var sp = raw.stopPrice !== undefined && raw.stopPrice !== null && raw.stopPrice !== "" ? Number(raw.stopPrice) : null;
    if (tp !== null && (!isNum(tp) || tp <= 0 || tp >= 1e12)) tp = null;
    if (sp !== null && (!isNum(sp) || sp <= 0 || sp >= 1e12)) sp = null;
    var thesis = typeof raw.thesis === "string" ? raw.thesis.trim().slice(0, 800) : "";
    var catalysts = typeof raw.catalysts === "string" ? raw.catalysts.trim().slice(0, 500) : "";
    var risks = typeof raw.risks === "string" ? raw.risks.trim().slice(0, 500) : "";
    if (!stance && tp === null && sp === null && !thesis && !catalysts && !risks) return null;

    var cur = typeof raw.currency === "string" && raw.currency.trim()
      ? raw.currency.trim().toUpperCase()
      : (fallbackTicker ? inferCurrency(fallbackTicker) : "USD");
    var upd = typeof raw.updatedAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(raw.updatedAt.trim())
      ? raw.updatedAt.trim().slice(0, 10)
      : todayYmd();

    var out = { currency: cur, updatedAt: upd };
    if (stance) out.stance = stance;
    if (tp !== null) out.targetPrice = tp;
    if (sp !== null) out.stopPrice = sp;
    if (thesis) out.thesis = thesis;
    if (catalysts) out.catalysts = catalysts;
    if (risks) out.risks = risks;
    return out;
  }

  function load() {
    notes = {};
    try {
      var raw = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
      if (raw && typeof raw === "object") {
        Object.keys(raw).forEach(function (k) {
          var tk = normTicker(k);
          var clean = sanitizeNote(raw[k], tk);
          if (tk && clean) notes[tk] = clean;
        });
      }
    } catch (e) {}
  }

  function save() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(notes)); return true; } catch (e) { return false; }
  }
  load();

  function get(ticker) {
    var tk = normTicker(ticker);
    return notes[tk] ? Object.assign({}, notes[tk]) : null;
  }
  function getAll() {
    var out = {};
    Object.keys(notes).forEach(function (k) { out[k] = Object.assign({}, notes[k]); });
    return out;
  }
  function set(ticker, entry) {
    var tk = normTicker(ticker);
    var clean = sanitizeNote(entry, tk);
    if (!tk || !clean) return false;
    var prev = notes[tk];
    notes[tk] = clean;
    if (!save()) {
      if (prev) notes[tk] = prev; else delete notes[tk];
      return false;
    }
    return true;
  }
  function remove(ticker) {
    var tk = normTicker(ticker);
    if (!notes[tk]) return false;
    var prev = notes[tk];
    delete notes[tk];
    if (!save()) {
      notes[tk] = prev;
      return false;
    }
    return true;
  }
  function clearAll() {
    var prev = notes;
    notes = {};
    if (!save()) {
      notes = prev;
      return false;
    }
    return true;
  }
  function exportData() {
    var out = {};
    Object.keys(notes).forEach(function (k) { out[k] = Object.assign({}, notes[k]); });
    return out;
  }
  function importData(rawObj, mode) {
    if (!rawObj || typeof rawObj !== "object") return { ok: false, error: "研究笔记格式无效。" };
    var next = mode === "merge" ? getAll() : {};
    var count = 0;
    Object.keys(rawObj).forEach(function (k) {
      var tk = normTicker(k);
      var clean = sanitizeNote(rawObj[k], tk);
      if (tk && clean) { next[tk] = clean; count++; }
    });
    if (!count && mode !== "replace_empty") return { ok: false, error: "未识别到有效的研究笔记。" };
    var prev = notes;
    notes = next;
    if (!save()) {
      notes = prev;
      return { ok: false, error: "保存失败：浏览器本地存储不可用或空间已满。" };
    }
    return { ok: true, count: Object.keys(notes).length };
  }

  // ------------------------------------------------------------ price resolution & alert evaluation
  function resolveStockPrice(ticker, stockObj) {
    var tk = normTicker(ticker);
    var SD = window.StockDash;
    var s = stockObj || null;
    if (!s && SD && SD.findStock) s = SD.findStock(tk);
    if (!s && SD && SD.baseStockMap) s = SD.baseStockMap()[tk] || null;

    var cur = inferCurrency(tk, (s && s.currency) || (notes[tk] && notes[tk].currency));
    var name = (s && s.name) || tk;
    var price = null;
    if (s) {
      var baseM = SD && SD.overviewMetricOf ? SD.overviewMetricOf(s) : { price: s.price, currency: s.currency };
      var m = SD && SD.withLiveQuote ? SD.withLiveQuote(s, baseM) : baseM;
      if (isNum(m.price) && m.price > 0) price = m.price;
      if (m.currency) cur = String(m.currency).toUpperCase();
    }
    if (!isNum(price) && window.StockLiveQuotes && typeof window.StockLiveQuotes.get === "function") {
      var lq = window.StockLiveQuotes.get(tk);
      if (lq && isNum(lq.price) && lq.price > 0 && (!lq.currency || lq.currency === cur)) {
        price = lq.price;
      }
    }
    return { ticker: tk, name: name, currency: cur, price: price };
  }

  function evaluateAlert(ticker, price, currency) {
    var tk = normTicker(ticker);
    var n = notes[tk];
    if (!n) return null;
    var nCur = n.currency ? String(n.currency).toUpperCase() : inferCurrency(tk);
    var qCur = currency ? String(currency).toUpperCase() : nCur;
    if (nCur && qCur && nCur !== qCur) return null; // 币种不一致不触发跨币种误报
    var hasP = isNum(price) && price > 0;
    var tp = isNum(n.targetPrice) && n.targetPrice > 0 ? n.targetPrice : null;
    var sp = isNum(n.stopPrice) && n.stopPrice > 0 ? n.stopPrice : null;
    var targetPct = (hasP && tp !== null) ? ((tp / price - 1) * 100) : null;
    var stopPct = (hasP && sp !== null) ? ((sp / price - 1) * 100) : null;
    return {
      ticker: tk,
      currency: nCur,
      targetPrice: tp,
      stopPrice: sp,
      targetPct: targetPct,
      stopPct: stopPct,
      hitTarget: !!(hasP && tp !== null && price >= tp),
      hitStop: !!(hasP && sp !== null && price <= sp),
      stance: n.stance || ""
    };
  }

  // ------------------------------------------------------------ rendering on stock page
  function renderStockActionBtn(s) {
    if (!s || !s.ticker) return "";
    var tk = normTicker(s.ticker);
    if (notes[tk]) return ""; // 有研究计划时展示下方摘要条
    return '<button type="button" class="btn" data-nt-edit="' + esc(tk) + '">+ 研究计划</button>';
  }

  function renderStockStrip(s) {
    if (!s || !s.ticker) return "";
    var tk = normTicker(s.ticker);
    var n = notes[tk];
    if (!n) return "";
    var info = resolveStockPrice(tk, s);
    var cur = n.currency || info.currency;
    var ev = evaluateAlert(tk, info.price, info.currency);
    var stMeta = n.stance && STANCE_MAP[n.stance] ? STANCE_MAP[n.stance] : null;
    var summaryText = n.thesis || n.catalysts || n.risks || "";
    var shortSummary = summaryText.length > 72 ? summaryText.slice(0, 72) + "…" : summaryText;

    var items = [];
    if (stMeta) {
      items.push('<span class="nt-stance ' + stMeta.cls + '">' + esc(stMeta.label) + "</span>");
    }
    if (isNum(n.targetPrice)) {
      var tExtra = "";
      if (ev && ev.hitTarget) tExtra = ' <em class="nt-hit-up">已达目标</em>';
      else if (ev && isNum(ev.targetPct)) tExtra = ' <em class="up">(' + esc(fmtPct(ev.targetPct)) + ")</em>";
      items.push('<span>目标价 <b>' + esc(fmtPrice(n.targetPrice, cur)) + "</b>" + tExtra + "</span>");
    }
    if (isNum(n.stopPrice)) {
      var sExtra = "";
      if (ev && ev.hitStop) sExtra = ' <em class="nt-hit-down">触及止损</em>';
      else if (ev && isNum(ev.stopPct)) sExtra = ' <em class="down">(' + esc(fmtPct(ev.stopPct)) + ")</em>";
      items.push('<span>止损位 <b>' + esc(fmtPrice(n.stopPrice, cur)) + "</b>" + sExtra + "</span>");
    }
    if (shortSummary) {
      items.push('<span class="nt-thesis-snip" title="' + esc(summaryText) + '">' + esc(shortSummary) + "</span>");
    }
    if (n.updatedAt) {
      items.push('<span class="muted small">更新 ' + esc(n.updatedAt) + "</span>");
    }

    return '<div class="nt-strip" id="nt-stock-strip" data-nt-ticker="' + esc(tk) + '">' +
      '<span class="nt-strip-tag">研究计划</span>' +
      '<div class="nt-strip-items">' + items.join("") + "</div>" +
      '<button type="button" class="btn pf-btn-sm nt-strip-edit" data-nt-edit="' + esc(tk) + '">查看 / 编辑</button>' +
    "</div>";
  }

  // ------------------------------------------------------------ modal
  var modalEl = null;
  var modalTicker = "";
  var modalStance = "";
  var modalMsg = { text: "", kind: "" };
  var ntLastFocus = null;

  function ensureModal() {
    if (modalEl) return modalEl;
    modalEl = document.createElement("div");
    modalEl.className = "earn-modal nt-modal";
    modalEl.id = "nt-modal";
    modalEl.hidden = true;
    document.body.appendChild(modalEl);

    modalEl.addEventListener("click", function (e) {
      if (e.target.hasAttribute("data-nt-close") || e.target.closest("[data-nt-close]")) {
        closeModal();
        return;
      }
      var stBtn = e.target.closest("[data-nt-stance]");
      if (stBtn) {
        var val = stBtn.getAttribute("data-nt-stance") || "";
        modalStance = modalStance === val ? "" : val;
        modalEl.querySelectorAll("[data-nt-stance]").forEach(function (b) {
          b.setAttribute("aria-pressed", String(b.getAttribute("data-nt-stance") === modalStance));
        });
        return;
      }
      if (e.target.closest("[data-nt-clear-one]")) {
        if (modalTicker && notes[modalTicker] && !window.confirm("确定清除 " + modalTicker + " 的研究笔记与交易计划吗？")) return;
        if (modalTicker && notes[modalTicker]) {
          remove(modalTicker);
          closeModal();
          if (window.StockDash && window.StockDash.render) window.StockDash.render();
        }
        return;
      }
    });

    modalEl.addEventListener("input", function (e) {
      if (e.target && (e.target.id === "nt-in-target" || e.target.id === "nt-in-stop")) {
        updatePlanPreview();
      }
    });

    modalEl.addEventListener("submit", function (e) {
      if (!e.target || e.target.id !== "nt-form") return;
      e.preventDefault();
      var info = resolveStockPrice(modalTicker);
      var tpRaw = String((modalEl.querySelector("#nt-in-target") || {}).value || "").trim();
      var spRaw = String((modalEl.querySelector("#nt-in-stop") || {}).value || "").trim();
      var thesis = String((modalEl.querySelector("#nt-in-thesis") || {}).value || "").trim();
      var catalysts = String((modalEl.querySelector("#nt-in-catalysts") || {}).value || "").trim();
      var risks = String((modalEl.querySelector("#nt-in-risks") || {}).value || "").trim();

      var tp = tpRaw ? Number(tpRaw) : null;
      var sp = spRaw ? Number(spRaw) : null;
      if (tpRaw && (!isNum(tp) || tp <= 0)) { setModalMsg("目标价必须大于 0。", "err"); return; }
      if (spRaw && (!isNum(sp) || sp <= 0)) { setModalMsg("止损价必须大于 0。", "err"); return; }
      if (tp !== null && sp !== null && sp >= tp) {
        setModalMsg("止损价应低于目标价，请核对后保存。", "err");
        return;
      }
      if (!modalStance && tp === null && sp === null && !thesis && !catalysts && !risks) {
        setModalMsg("请至少填写一项立场、目标/止损价或研究逻辑。", "err");
        return;
      }
      var ok = set(modalTicker, {
        stance: modalStance,
        targetPrice: tp,
        stopPrice: sp,
        currency: info.currency,
        thesis: thesis,
        catalysts: catalysts,
        risks: risks,
        updatedAt: todayYmd()
      });
      if (!ok) {
        setModalMsg("保存失败：浏览器本地存储不可用或空间已满。", "err");
        return;
      }
      closeModal();
      if (window.StockDash && window.StockDash.render) window.StockDash.render();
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

  function setModalMsg(text, kind) {
    modalMsg = { text: text || "", kind: kind || "" };
    if (!modalEl) return;
    var el = modalEl.querySelector("#nt-msg");
    if (!el) return;
    el.className = "wl-msg " + (kind === "err" ? "is-err" : "is-ok");
    el.textContent = modalMsg.text;
    el.hidden = !modalMsg.text;
  }

  function updatePlanPreview() {
    if (!modalEl) return;
    var pv = modalEl.querySelector("#nt-preview");
    if (!pv) return;
    var info = resolveStockPrice(modalTicker);
    var cur = info.currency;
    var tpRaw = String((modalEl.querySelector("#nt-in-target") || {}).value || "").trim();
    var spRaw = String((modalEl.querySelector("#nt-in-stop") || {}).value || "").trim();
    var tp = tpRaw ? Number(tpRaw) : null;
    var sp = spRaw ? Number(spRaw) : null;
    if (!isNum(info.price) || !(info.price > 0)) {
      pv.innerHTML = '<span class="muted small">设置目标价/止损价后，将在 K 线主图叠加虚线并在「今日关注」触价预警。</span>';
      return;
    }
    var parts = ['<span>当前价 <b>' + esc(fmtPrice(info.price, cur)) + "</b></span>"];
    if (isNum(tp) && tp > 0) {
      var upPct = (tp / info.price - 1) * 100;
      parts.push('<span>距目标 <b class="' + (upPct >= 0 ? "up" : "down") + '">' + esc(fmtPct(upPct)) + "</b></span>");
    }
    if (isNum(sp) && sp > 0) {
      var dnPct = (sp / info.price - 1) * 100;
      parts.push('<span>距止损 <b class="' + (dnPct <= 0 ? "down" : "up") + '">' + esc(fmtPct(dnPct)) + "</b></span>");
    }
    if (isNum(tp) && tp > 0 && isNum(sp) && sp > 0 && info.price > sp && tp > info.price) {
      var rr = (tp - info.price) / (info.price - sp);
      parts.push("<span>盈亏比 <b>" + rr.toFixed(2) + " : 1</b></span>");
    }
    pv.innerHTML = parts.join(" · ");
  }

  function renderModal() {
    var m = ensureModal();
    var info = resolveStockPrice(modalTicker);
    var existing = notes[modalTicker] || null;
    var cur = (existing && existing.currency) || info.currency;
    var msgCls = modalMsg.kind === "err" ? "is-err" : "is-ok";
    var msgHtml = '<div id="nt-msg" class="wl-msg ' + msgCls + '" role="status"' + (modalMsg.text ? "" : " hidden") + ">" + esc(modalMsg.text) + "</div>";

    var stanceBtns = STANCES.map(function (st) {
      return '<button type="button" data-nt-stance="' + st.id + '" aria-pressed="' + (modalStance === st.id) + '">' + esc(st.label) + "</button>";
    }).join("");

    m.innerHTML = '<div class="em-backdrop" data-nt-close="1"></div>' +
      '<div class="em-dialog wl-dialog pf-dialog nt-dialog" role="dialog" aria-modal="true" aria-label="个股研究笔记与交易计划">' +
        '<div class="em-head">' +
          '<div><h3>研究笔记与交易计划 · ' + esc(info.name) + " (" + esc(info.ticker) + ')</h3>' +
            '<div class="muted small">仅保存在本地设备（随配置码跨设备同步）· 目标/止损线同步叠加至 K 线</div></div>' +
          '<button type="button" class="em-close" data-nt-close="1" aria-label="关闭">✕</button>' +
        "</div>" +
        '<form id="nt-form" class="em-body pf-form">' +
          msgHtml +
          '<div class="pf-field"><span>研究立场（可再点取消）</span><div class="seg nt-stance-seg" role="group" aria-label="研究立场">' + stanceBtns + "</div></div>" +
          '<div class="pf-field-row">' +
            '<label class="pf-field"><span>目标价（' + esc(curPrefix(cur)) + " " + esc(cur) + '，可选）</span>' +
              '<input id="nt-in-target" class="pf-input" type="number" step="any" min="0" placeholder="例如 180" value="' + (existing && isNum(existing.targetPrice) ? esc(existing.targetPrice) : "") + '"></label>' +
            '<label class="pf-field"><span>止损 / 警示价（' + esc(curPrefix(cur)) + " " + esc(cur) + '，可选）</span>' +
              '<input id="nt-in-stop" class="pf-input" type="number" step="any" min="0" placeholder="例如 110" value="' + (existing && isNum(existing.stopPrice) ? esc(existing.stopPrice) : "") + '"></label>' +
          "</div>" +
          '<div id="nt-preview" class="pf-preview"></div>' +
          '<label class="pf-field"><span>核心投资逻辑（Thesis）</span>' +
            '<textarea id="nt-in-thesis" class="pf-input nt-ta" rows="3" maxlength="800" placeholder="例如：数据中心需求延续、估值处于近三年中位数下方…">' + esc(existing && existing.thesis ? existing.thesis : "") + "</textarea></label>" +
          '<div class="pf-field-row">' +
            '<label class="pf-field"><span>关键催化剂（Catalysts）</span>' +
              '<textarea id="nt-in-catalysts" class="pf-input nt-ta" rows="2" maxlength="500" placeholder="例如：下季财报指引、新品放量、回购计划…">' + esc(existing && existing.catalysts ? existing.catalysts : "") + "</textarea></label>" +
            '<label class="pf-field"><span>核心风险点（Risks）</span>' +
              '<textarea id="nt-in-risks" class="pf-input nt-ta" rows="2" maxlength="500" placeholder="例如：毛利率承压、政策/关税风险、竞争加剧…">' + esc(existing && existing.risks ? existing.risks : "") + "</textarea></label>" +
          "</div>" +
          '<div class="pf-form-foot">' +
            (existing ? '<button type="button" class="btn pf-btn-del" data-nt-clear-one="1">清除笔记</button>' : "<span></span>") +
            '<div class="pf-form-right">' +
              '<button type="button" class="btn" data-nt-close="1">取消</button>' +
              '<button type="submit" class="btn btn-primary">保存计划</button>' +
            "</div>" +
          "</div>" +
        "</form>" +
      "</div>";
    updatePlanPreview();
  }

  // ------------------------------------------------------------ Research Notes Hub (集中工作台)
  var hubModalEl = null;
  var hubLastFocus = null;
  var hubState = { filter: "all", sort: "default", query: "" };
  var hubStatusMsg = "";
  var hubStatusTimer = null;

  function computeRR(price, target, stop) {
    if (!isNum(price) || !(price > 0) || !isNum(target) || !isNum(stop)) return null;
    if (!(target > price && price > stop)) return null;
    var risk = price - stop;
    return risk > 0 ? (target - price) / risk : null;
  }

  function buildHubRows(opts) {
    opts = opts || {};
    var filter = opts.filter || "all";
    var sort = opts.sort || "default";
    var query = String(opts.query || "").trim().toLowerCase();
    var holdingsMap = window.StockPortfolio && typeof window.StockPortfolio.getAll === "function"
      ? window.StockPortfolio.getAll()
      : {};

    var all = Object.keys(notes).map(function (tk) {
      var n = notes[tk];
      var info = resolveStockPrice(tk);
      var cur = n.currency || info.currency;
      var ev = evaluateAlert(tk, info.price, info.currency);
      var rr = computeRR(info.price, n.targetPrice, n.stopPrice);
      var stMeta = n.stance && STANCE_MAP[n.stance] ? STANCE_MAP[n.stance] : null;
      return {
        ticker: tk,
        name: info.name || tk,
        currency: cur,
        price: isNum(info.price) ? info.price : null,
        stance: n.stance || "",
        stanceLabel: stMeta ? stMeta.label : "未设立场",
        stanceCls: stMeta ? stMeta.cls : "",
        targetPrice: isNum(n.targetPrice) ? n.targetPrice : null,
        stopPrice: isNum(n.stopPrice) ? n.stopPrice : null,
        targetPct: ev && isNum(ev.targetPct) ? ev.targetPct : null,
        stopPct: ev && isNum(ev.stopPct) ? ev.stopPct : null,
        hitTarget: !!(ev && ev.hitTarget),
        hitStop: !!(ev && ev.hitStop),
        hasAlert: !!(ev && (ev.hitTarget || ev.hitStop)),
        rr: isNum(rr) ? rr : null,
        isHeld: !!holdingsMap[tk],
        thesis: n.thesis || "",
        catalysts: n.catalysts || "",
        risks: n.risks || "",
        updatedAt: n.updatedAt || ""
      };
    });

    var counts = { all: all.length, alert: 0, hitTarget: 0, hitStop: 0, bull: 0, hold: 0, watch: 0, avoid: 0 };
    all.forEach(function (r) {
      if (r.hasAlert) counts.alert++;
      if (r.hitTarget) counts.hitTarget++;
      if (r.hitStop) counts.hitStop++;
      if (r.stance && counts[r.stance] !== undefined) counts[r.stance]++;
    });

    var rows = all.filter(function (r) {
      if (filter === "alert" && !r.hasAlert) return false;
      if (filter !== "all" && filter !== "alert" && r.stance !== filter) return false;
      if (query) {
        var hay = (r.ticker + " " + r.name + " " + r.stanceLabel + " " + r.thesis + " " + r.catalysts + " " + r.risks).toLowerCase();
        if (hay.indexOf(query) < 0) return false;
      }
      return true;
    });

    rows.sort(function (a, b) {
      if (sort === "rr") {
        var ra = isNum(a.rr) ? a.rr : -1;
        var rb = isNum(b.rr) ? b.rr : -1;
        if (rb !== ra) return rb - ra;
      } else if (sort === "upside") {
        var ua = isNum(a.targetPct) ? a.targetPct : -1e9;
        var ub = isNum(b.targetPct) ? b.targetPct : -1e9;
        if (ub !== ua) return ub - ua;
      } else if (sort === "stop") {
        // 距止损越近（绝对值越小或已跌破为正）越靠前
        var sa = isNum(a.stopPct) ? Math.abs(a.stopPct) : 1e9;
        var sb = isNum(b.stopPct) ? Math.abs(b.stopPct) : 1e9;
        if (a.hitStop !== b.hitStop) return a.hitStop ? -1 : 1;
        if (sa !== sb) return sa - sb;
      } else if (sort === "updated") {
        if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
      } else {
        if (a.hitStop !== b.hitStop) return a.hitStop ? -1 : 1;
        if (a.hitTarget !== b.hitTarget) return a.hitTarget ? -1 : 1;
        if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
      }
      return a.ticker.localeCompare(b.ticker);
    });

    return { rows: rows, all: all, counts: counts };
  }

  function exportMarkdown(opts) {
    var res = buildHubRows(opts || { filter: "all", sort: "default", query: "" });
    var lines = [
      "# 股票投研笔记与交易计划备忘录",
      "",
      "- 导出日期：" + todayYmd(),
      "- 计划总数：" + res.counts.all + " 只（重点看多 " + res.counts.bull + " · 等待买点 " + res.counts.watch + " · 持有观察 " + res.counts.hold + " · 谨慎回避 " + res.counts.avoid + "）",
      "- 触价预警：已达目标 " + res.counts.hitTarget + " 只 / 触及止损 " + res.counts.hitStop + " 只",
      ""
    ];
    if (!res.rows.length) {
      lines.push("> 当前暂无研究笔记记录。");
      return lines.join("\n");
    }
    lines.push("## 交易计划速览");
    lines.push("");
    lines.push("| 股票 | 立场 | 现价 | 目标价 (空间) | 止损位 (缓冲) | 盈亏比 R/R | 状态 | 更新日 |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
    res.rows.forEach(function (r) {
      var tpTxt = isNum(r.targetPrice) ? fmtPrice(r.targetPrice, r.currency) + (isNum(r.targetPct) ? " (" + fmtPct(r.targetPct) + ")" : "") : "—";
      var spTxt = isNum(r.stopPrice) ? fmtPrice(r.stopPrice, r.currency) + (isNum(r.stopPct) ? " (" + fmtPct(r.stopPct) + ")" : "") : "—";
      var rrTxt = isNum(r.rr) ? r.rr.toFixed(2) + " : 1" : "—";
      var stTxt = r.hitStop ? "触及止损" : r.hitTarget ? "已达目标" : (r.isHeld ? "持仓跟踪" : "观察中");
      lines.push("| " + r.name + " (" + r.ticker + ") | " + r.stanceLabel + " | " + fmtPrice(r.price, r.currency) + " | " + tpTxt + " | " + spTxt + " | " + rrTxt + " | " + stTxt + " | " + (r.updatedAt || "—") + " |");
    });
    lines.push("");
    lines.push("## 个股研究明细");
    lines.push("");
    res.rows.forEach(function (r) {
      lines.push("### " + r.name + " (" + r.ticker + ") · " + r.stanceLabel + (r.isHeld ? " [持仓]" : ""));
      if (isNum(r.targetPrice) || isNum(r.stopPrice)) {
        lines.push("- **交易计划**：现价 " + fmtPrice(r.price, r.currency) +
          (isNum(r.targetPrice) ? " / 目标价 " + fmtPrice(r.targetPrice, r.currency) : "") +
          (isNum(r.stopPrice) ? " / 止损位 " + fmtPrice(r.stopPrice, r.currency) : "") +
          (isNum(r.rr) ? " / 盈亏比 " + r.rr.toFixed(2) + " : 1" : ""));
      }
      if (r.thesis) lines.push("- **核心逻辑**：" + r.thesis.replace(/\r?\n+/g, " "));
      if (r.catalysts) lines.push("- **关键催化剂**：" + r.catalysts.replace(/\r?\n+/g, " "));
      if (r.risks) lines.push("- **核心风险**：" + r.risks.replace(/\r?\n+/g, " "));
      lines.push("- **更新时间**：" + (r.updatedAt || "—"));
      lines.push("");
    });
    return lines.join("\n");
  }

  function renderHubBtn() {
    var res = buildHubRows({ filter: "all" });
    var n = res.counts.all;
    var alertN = res.counts.alert;
    return '<button type="button" class="btn nt-hub-btn" data-nt-hub-open="1">' +
      '<span>📝 研究工作台' + (n ? " (" + n + ")" : "") + "</span>" +
      (alertN ? '<span class="nt-hub-alert-dot" title="' + alertN + ' 只触及目标/止损预警">' + alertN + "</span>" : "") +
    "</button>";
  }

  function hubCandidates() {
    var SD = window.StockDash;
    var list = [];
    var seen = {};
    function push(tk, name) {
      var norm = normTicker(tk);
      if (!norm || seen[norm]) return;
      seen[norm] = true;
      list.push({ ticker: norm, name: name || norm, hasNote: !!notes[norm] });
    }
    if (SD && SD.state && Array.isArray(SD.state.stocks)) {
      SD.state.stocks.forEach(function (s) { if (s && !s.preview && s.ticker) push(s.ticker, s.name); });
    }
    if (window.StockPortfolio && typeof window.StockPortfolio.getAll === "function") {
      var hm = window.StockPortfolio.getAll();
      Object.keys(hm).forEach(function (tk) { push(tk, (hm[tk] && hm[tk].name) || tk); });
    }
    return list;
  }

  function setHubStatus(text) {
    hubStatusMsg = text || "";
    if (hubStatusTimer) clearTimeout(hubStatusTimer);
    if (hubModalEl) {
      var el = hubModalEl.querySelector("#nt-hub-status");
      if (el) el.textContent = hubStatusMsg;
    }
    if (hubStatusMsg) {
      hubStatusTimer = setTimeout(function () {
        hubStatusMsg = "";
        if (hubModalEl) {
          var el2 = hubModalEl.querySelector("#nt-hub-status");
          if (el2) el2.textContent = "";
        }
      }, 3000);
    }
  }

  function ensureHubModal() {
    if (hubModalEl) return hubModalEl;
    hubModalEl = document.createElement("div");
    hubModalEl.className = "earn-modal nt-hub-modal";
    hubModalEl.id = "nt-hub-modal";
    hubModalEl.hidden = true;
    document.body.appendChild(hubModalEl);

    hubModalEl.addEventListener("click", function (e) {
      if (e.target.hasAttribute("data-nt-hub-close") || e.target.closest("[data-nt-hub-close]")) {
        closeHubModal();
        return;
      }
      var fBtn = e.target.closest("[data-nt-hub-filter]");
      if (fBtn) {
        hubState.filter = fBtn.getAttribute("data-nt-hub-filter") || "all";
        renderHubModal();
        return;
      }
      var goBtn = e.target.closest("[data-nt-hub-go]");
      if (goBtn) {
        var goTk = goBtn.getAttribute("data-nt-hub-go") || "";
        closeHubModal();
        if (goTk && window.StockDash && typeof window.StockDash.openStock === "function") {
          window.StockDash.openStock(goTk, "market");
        }
        return;
      }
      var newBtn = e.target.closest("[data-nt-hub-new]");
      if (newBtn) {
        var sel = hubModalEl.querySelector("#nt-hub-add-sel");
        var inp = hubModalEl.querySelector("#nt-hub-add-inp");
        var rawTk = (inp && inp.value.trim()) || (sel && sel.value) || "";
        var tk = normTicker(rawTk);
        if (!tk) { setHubStatus("请先选择自选股或输入有效股票代码（如 NVDA、0700.HK、600519.SS）。"); return; }
        if (inp) inp.value = "";
        openEditModal(tk);
        return;
      }
      var copyBtn = e.target.closest("[data-nt-hub-copy-md]");
      if (copyBtn) {
        var md = exportMarkdown({ filter: hubState.filter, sort: hubState.sort, query: hubState.query });
        var done = function (ok) { setHubStatus(ok ? "已复制 Markdown 投研备忘录，可直接粘贴到 Notion / Obsidian。" : "复制失败，请使用「下载 .md」按钮。"); };
        if (window.StockDash && typeof window.StockDash.copyText === "function") {
          window.StockDash.copyText(md).then(done);
        } else if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(md).then(function () { done(true); }, function () { done(false); });
        } else {
          done(false);
        }
        return;
      }
      var dlBtn = e.target.closest("[data-nt-hub-dl-md]");
      if (dlBtn) {
        var mdText = exportMarkdown({ filter: hubState.filter, sort: hubState.sort, query: hubState.query });
        try {
          var blob = new Blob([mdText], { type: "text/markdown;charset=utf-8" });
          var url = URL.createObjectURL(blob);
          var a = document.createElement("a");
          a.href = url;
          a.download = "stock-research-notes-" + todayYmd() + ".md";
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
          setHubStatus("已导出 Markdown 备忘录文件。");
        } catch (err) {
          setHubStatus("当前环境不支持文件下载，请点击「复制 Markdown」。");
        }
        return;
      }
    });

    hubModalEl.addEventListener("change", function (e) {
      if (e.target && e.target.id === "nt-hub-sort") {
        hubState.sort = e.target.value || "default";
        renderHubModal();
      }
    });

    hubModalEl.addEventListener("input", function (e) {
      if (e.target && e.target.id === "nt-hub-q") {
        hubState.query = e.target.value || "";
        var listBox = hubModalEl.querySelector("#nt-hub-list");
        if (listBox) listBox.innerHTML = renderHubListHtml(buildHubRows(hubState));
      }
    });

    document.addEventListener("keydown", function (e) {
      if (!hubModalEl || hubModalEl.hidden) return;
      if (modalEl && !modalEl.hidden) return; // 单股编辑弹窗优先响应 Esc / Tab
      if (window.StockDash && window.StockDash.handleModalKeydown) {
        window.StockDash.handleModalKeydown(hubModalEl, e, closeHubModal);
      } else if (e.key === "Escape") {
        closeHubModal();
      }
    });
    return hubModalEl;
  }

  function renderHubListHtml(res) {
    if (!res.all.length) {
      return '<div class="search-note">尚未记录任何个股研究笔记。在上方选择股票或输入代码点击「+ 新建笔记」，即可设置目标价、止损位、核心逻辑并同步叠加至 K 线。</div>';
    }
    if (!res.rows.length) {
      return '<div class="search-note">当前筛选或搜索条件下没有匹配的研究笔记。</div>';
    }
    return '<div class="nt-hub-cards">' + res.rows.map(function (r) {
      var alertBadge = r.hitStop
        ? '<span class="td-tag td-tag-down">触及止损位</span>'
        : r.hitTarget ? '<span class="td-tag td-tag-up">已达目标价</span>' : "";
      var stanceBadge = r.stanceCls ? '<span class="nt-stance ' + esc(r.stanceCls) + '">' + esc(r.stanceLabel) + "</span>" : '<span class="tag">未设立场</span>';
      var heldBadge = r.isHeld ? '<span class="td-tag td-tag-held">持仓</span>' : "";
      var tpSub = isNum(r.targetPct) ? ' <em class="' + (r.targetPct >= 0 ? "up" : "down") + '">(' + esc(fmtPct(r.targetPct)) + ")</em>" : "";
      var spSub = isNum(r.stopPct) ? ' <em class="' + (r.stopPct <= 0 ? "down" : "up") + '">(' + esc(fmtPct(r.stopPct)) + ")</em>" : "";
      var rrHtml = isNum(r.rr)
        ? '<span><i class="k">盈亏比 R/R</i> <b class="' + (r.rr >= 2 ? "up" : "") + '">' + r.rr.toFixed(2) + " : 1</b></span>"
        : '<span><i class="k">盈亏比 R/R</i> <b>—</b></span>';
      var notesParts = [];
      if (r.thesis) notesParts.push('<div class="nt-hub-note-row"><span class="k">核心逻辑</span><span>' + esc(r.thesis) + "</span></div>");
      if (r.catalysts) notesParts.push('<div class="nt-hub-note-row"><span class="k">关键催化</span><span>' + esc(r.catalysts) + "</span></div>");
      if (r.risks) notesParts.push('<div class="nt-hub-note-row"><span class="k">核心风险</span><span>' + esc(r.risks) + "</span></div>");

      return '<article class="nt-hub-card' + (r.hitStop ? " is-stop" : r.hitTarget ? " is-target" : "") + '">' +
        '<div class="nt-hub-c-hd">' +
          '<div class="nt-hub-c-id"><b>' + esc(r.name) + '</b><span class="muted small">' + esc(r.ticker) + "</span>" + stanceBadge + heldBadge + alertBadge + "</div>" +
          '<div class="nt-hub-c-ops">' +
            '<span class="muted small">' + esc(r.updatedAt ? "更新 " + r.updatedAt : "") + "</span>" +
            '<button type="button" class="btn pf-btn-sm" data-nt-hub-go="' + esc(r.ticker) + '">看个股</button>' +
            '<button type="button" class="btn pf-btn-sm" data-nt-edit="' + esc(r.ticker) + '">编辑</button>' +
          "</div>" +
        "</div>" +
        '<div class="nt-hub-metrics">' +
          '<span><i class="k">当前价</i> <b>' + esc(fmtPrice(r.price, r.currency)) + "</b></span>" +
          '<span><i class="k">目标价</i> <b>' + esc(fmtPrice(r.targetPrice, r.currency)) + "</b>" + tpSub + "</span>" +
          '<span><i class="k">止损位</i> <b>' + esc(fmtPrice(r.stopPrice, r.currency)) + "</b>" + spSub + "</span>" +
          rrHtml +
        "</div>" +
        (notesParts.length ? '<div class="nt-hub-notes">' + notesParts.join("") + "</div>" : "") +
      "</article>";
    }).join("") + "</div>";
  }

  function renderHubModal() {
    var m = ensureHubModal();
    var res = buildHubRows(hubState);
    var c = res.counts;
    var cands = hubCandidates();
    var candOpts = '<option value="">从自选 / 持仓选择…</option>' + cands.map(function (x) {
      return '<option value="' + esc(x.ticker) + '">' + esc(x.name + " (" + x.ticker + ")" + (x.hasNote ? " · 已有笔记" : "")) + "</option>";
    }).join("");

    var filterDefs = [
      ["all", "全部 (" + c.all + ")"],
      ["alert", "触价预警 (" + c.alert + ")"],
      ["bull", "重点看多 (" + c.bull + ")"],
      ["watch", "等待买点 (" + c.watch + ")"],
      ["hold", "持有观察 (" + c.hold + ")"],
      ["avoid", "谨慎回避 (" + c.avoid + ")"]
    ];
    var filterBtns = filterDefs.map(function (o) {
      return '<button type="button" data-nt-hub-filter="' + o[0] + '" aria-pressed="' + (hubState.filter === o[0]) + '">' + esc(o[1]) + "</button>";
    }).join("");

    var sortDefs = [
      ["default", "预警优先 / 最近更新"],
      ["rr", "盈亏比 R/R（高→低）"],
      ["upside", "距目标空间（大→小）"],
      ["stop", "距止损缓冲（紧→宽）"],
      ["updated", "最近更新"]
    ];
    var sortOpts = sortDefs.map(function (o) {
      return '<option value="' + o[0] + '"' + (hubState.sort === o[0] ? " selected" : "") + ">" + esc(o[1]) + "</option>";
    }).join("");

    m.innerHTML = '<div class="em-backdrop" data-nt-hub-close="1"></div>' +
      '<div class="em-dialog nt-hub-dialog" role="dialog" aria-modal="true" aria-label="研究笔记与交易计划工作台">' +
        '<div class="em-head">' +
          '<div class="em-titles">' +
            '<div class="em-company">研究笔记工作台（' + c.all + ' 只标的）</div>' +
            '<div class="em-sub">一屏复盘全部立场、目标空间、止损缓冲与盈亏比；数据保存在本机并随配置码同步</div>' +
          "</div>" +
          '<button type="button" class="em-close" data-nt-hub-close="1" aria-label="关闭">×</button>' +
        "</div>" +
        '<div class="em-body">' +
          '<div class="nt-hub-kpis">' +
            '<div class="nt-hub-kpi"><span class="k">已记录标的</span><b>' + c.all + "</b></div>" +
            '<div class="nt-hub-kpi' + (c.hitTarget ? " is-up" : "") + '"><span class="k">已达目标价</span><b>' + c.hitTarget + "</b></div>" +
            '<div class="nt-hub-kpi' + (c.hitStop ? " is-down" : "") + '"><span class="k">触及止损位</span><b>' + c.hitStop + "</b></div>" +
            '<div class="nt-hub-kpi"><span class="k">重点看多 / 等买点</span><b>' + c.bull + " / " + c.watch + "</b></div>" +
          "</div>" +
          '<div class="nt-hub-add">' +
            '<select id="nt-hub-add-sel" class="pf-input" aria-label="选择股票新建研究计划">' + candOpts + "</select>" +
            '<input id="nt-hub-add-inp" class="pf-input" type="text" placeholder="或输入任意代码如 AAPL / 0700.HK" aria-label="输入任意股票代码">' +
            '<button type="button" class="btn em-btn-primary" data-nt-hub-new="1">+ 新建 / 编辑</button>' +
          "</div>" +
          '<div class="nt-hub-toolbar">' +
            '<div class="filters" role="group" aria-label="立场与预警筛选">' + filterBtns + "</div>" +
            '<div class="nt-hub-tools-r">' +
              '<input id="nt-hub-q" class="pf-input nt-hub-q" type="search" value="' + esc(hubState.query) + '" placeholder="搜代码/逻辑/催化/风险…" aria-label="检索研究笔记">' +
              '<select id="nt-hub-sort" class="pf-input nt-hub-sort" aria-label="排序方式">' + sortOpts + "</select>" +
            "</div>" +
          "</div>" +
          '<div id="nt-hub-list">' + renderHubListHtml(res) + "</div>" +
          '<div class="nt-hub-foot">' +
            '<div class="nt-hub-foot-acts">' +
              '<button type="button" class="btn" data-nt-hub-copy-md="1">复制 Markdown 备忘录</button>' +
              '<button type="button" class="btn" data-nt-hub-dl-md="1">下载 .md 文件</button>' +
              '<span id="nt-hub-status" class="muted small" aria-live="polite">' + esc(hubStatusMsg) + "</span>" +
            "</div>" +
          "</div>" +
        "</div>" +
      "</div>";
  }

  function openHubModal() {
    hubLastFocus = document.activeElement;
    hubStatusMsg = "";
    renderHubModal();
    hubModalEl.hidden = false;
    document.documentElement.classList.add("earn-lock");
    var c = hubModalEl.querySelector(".em-close");
    if (c) setTimeout(function () { c.focus(); }, 20);
  }

  function closeHubModal() {
    if (!hubModalEl || hubModalEl.hidden) return;
    hubModalEl.hidden = true;
    if (!document.querySelector(".earn-modal:not([hidden])")) document.documentElement.classList.remove("earn-lock");
    if (hubLastFocus && hubLastFocus.focus) try { hubLastFocus.focus({ preventScroll: true }); } catch (e) {}
    hubLastFocus = null;
  }

  function openEditModal(ticker) {
    var tk = normTicker(ticker);
    if (!tk) return;
    ntLastFocus = document.activeElement;
    modalTicker = tk;
    modalStance = (notes[tk] && notes[tk].stance) || "";
    modalMsg = { text: "", kind: "" };
    renderModal();
    modalEl.hidden = false;
    document.documentElement.classList.add("earn-lock");
    var inp = modalEl.querySelector("#nt-in-target") || modalEl.querySelector(".em-close");
    if (inp) setTimeout(function () { inp.focus(); }, 20);
  }

  function closeModal() {
    if (!modalEl || modalEl.hidden) return;
    modalEl.hidden = true;
    if (hubModalEl && !hubModalEl.hidden) renderHubModal();
    if (!document.querySelector(".earn-modal:not([hidden])")) document.documentElement.classList.remove("earn-lock");
    if (ntLastFocus && ntLastFocus.focus) try { ntLastFocus.focus({ preventScroll: true }); } catch (e) {}
    ntLastFocus = null;
  }

  document.addEventListener("click", function (e) {
    var hubBtn = e.target && e.target.closest ? e.target.closest("[data-nt-hub-open]") : null;
    if (hubBtn) {
      e.stopPropagation();
      openHubModal();
      return;
    }
    var btn = e.target && e.target.closest ? e.target.closest("[data-nt-edit]") : null;
    if (!btn) return;
    e.stopPropagation();
    openEditModal(btn.getAttribute("data-nt-edit") || "");
  });

  window.StockNotes = {
    get: get,
    getAll: getAll,
    set: set,
    remove: remove,
    clearAll: clearAll,
    exportData: exportData,
    importData: importData,
    evaluateAlert: evaluateAlert,
    computeRR: computeRR,
    buildHubRows: buildHubRows,
    exportMarkdown: exportMarkdown,
    renderHubBtn: renderHubBtn,
    renderStockActionBtn: renderStockActionBtn,
    renderStockStrip: renderStockStrip,
    openHubModal: openHubModal,
    closeHubModal: closeHubModal,
    openEditModal: openEditModal
  };
})();
