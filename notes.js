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
    if (!document.querySelector(".earn-modal:not([hidden])")) document.documentElement.classList.remove("earn-lock");
    if (ntLastFocus && ntLastFocus.focus) try { ntLastFocus.focus({ preventScroll: true }); } catch (e) {}
    ntLastFocus = null;
  }

  document.addEventListener("click", function (e) {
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
    renderStockActionBtn: renderStockActionBtn,
    renderStockStrip: renderStockStrip,
    openEditModal: openEditModal
  };
})();
