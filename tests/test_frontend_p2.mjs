import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function makeStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
  };
}

function makeEl(tag, attrs = {}) {
  const listeners = new Map();
  const attrMap = new Map(Object.entries(attrs));
  const el = {
    tagName: String(tag || "DIV").toUpperCase(),
    id: attrs.id || "",
    className: attrs.class || "",
    hidden: false,
    disabled: false,
    innerHTML: "",
    textContent: "",
    value: "",
    scrollLeft: 0,
    style: {},
    children: [],
    parentNode: null,
    isConnected: true,
    focusedCount: 0,
    focus() { el.focusedCount++; if (el._doc) el._doc.activeElement = el; },
    blur() {},
    setAttribute(k, v) { attrMap.set(k, String(v)); if (k === "id") el.id = String(v); },
    getAttribute(k) { return attrMap.has(k) ? attrMap.get(k) : null; },
    removeAttribute(k) { attrMap.delete(k); },
    hasAttribute(k) { return attrMap.has(k); },
    classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatch(ev, evtObj) {
      (listeners.get(ev) || []).forEach((fn) => fn(evtObj));
    },
    appendChild(child) {
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    insertBefore(child) { return el.appendChild(child); },
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    closest() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  return el;
}

test("styles.css enforces WCAG AA light --text-3, global :focus-visible, and removes dead .dyn-kline", () => {
  const css = read("styles.css");
  assert.match(css, /--text-3:\s*#646c78;/);
  assert.match(css, /:focus-visible\s*\{\s*outline:\s*2px solid var\(--accent\)/);
  assert.ok(!css.includes(".dyn-kline"), "dead .dyn-kline rule should be removed");
  assert.ok(!/\.fomc-node:hover,\s*\.fomc-node:focus-visible\s*\{[^}]*outline:\s*none/.test(css));
  assert.ok(!/button\.earn-card:hover,\s*button\.earn-card:focus-visible\s*\{[^}]*outline:\s*none/.test(css));
  assert.ok(!/\.fomc-card:hover,\s*\.fomc-card:focus-visible\s*\{[^}]*outline:\s*none/.test(css));
});

test("app.js exposes shared StockDash utilities and traps Tab/Shift+Tab inside modal dialogs", () => {
  const src = read("app.js");
  const docListeners = new Map();
  const body = makeEl("body");
  const doc = {
    documentElement: makeEl("html"),
    body,
    activeElement: null,
    createElement(tag) { const e = makeEl(tag); e._doc = doc; return e; },
    querySelector(sel) {
      if (sel === "#theme-toggle" || sel === "#app" || sel === "#watchlist" || sel === "#primary-tabs" || sel === "#bottom-tabs") {
        const e = makeEl("div"); e._doc = doc; return e;
      }
      return null;
    },
    querySelectorAll() { return []; },
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
  };
  const win = {
    document: doc,
    localStorage: makeStorage(),
    location: { protocol: "https:", hostname: "example.com", hash: "" },
    navigator: {},
    history: { replaceState() {} },
    scrollTo() {},
    addEventListener() {},
    setTimeout,
    clearTimeout,
    fetch: () => new Promise(() => {}),
    StockDashHooks: {},
  };
  win.window = win;
  const ctx = vm.createContext(win);
  vm.runInContext(src, ctx);

  const SD = win.StockDash;
  assert.equal(typeof SD.bjToday, "function");
  assert.match(SD.bjToday(), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(typeof SD.fmtBjTime, "function");
  assert.match(SD.fmtBjTime("2026-12-30T01:00:00Z"), /^\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}$/);
  assert.equal(SD.translateUrl("javascript:alert(1)"), "#");
  assert.ok(SD.translateUrl("https://example.com/a").startsWith("https://translate.google.com/translate?"));
  assert.equal(typeof SD.copyText, "function");
  assert.equal(typeof SD.trapModalFocus, "function");
  assert.equal(typeof SD.handleModalKeydown, "function");
  assert.equal(typeof SD.refreshOverviewDom, "function");

  // Focus trap test: Tab on last wraps to first; Shift+Tab on first wraps to last; Escape closes
  const modal = makeEl("div");
  modal._doc = doc;
  const dialog = makeEl("div");
  dialog._doc = doc;
  const btn1 = makeEl("button");
  btn1._doc = doc;
  const btn2 = makeEl("button");
  btn2._doc = doc;
  dialog.appendChild(btn1);
  dialog.appendChild(btn2);
  modal.appendChild(dialog);
  modal.querySelector = (sel) => (sel === ".em-dialog" ? dialog : null);
  dialog.querySelectorAll = () => [btn1, btn2];

  doc.activeElement = btn2;
  let prevented = false;
  SD.trapModalFocus(modal, { key: "Tab", shiftKey: false, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(doc.activeElement, btn1);

  prevented = false;
  SD.trapModalFocus(modal, { key: "Tab", shiftKey: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(doc.activeElement, btn2);

  let closed = false;
  SD.handleModalKeydown(modal, { key: "Escape" }, () => { closed = true; });
  assert.equal(closed, true);
});

test("app.js renders keyboard-accessible overview sort/stock buttons with aria-sort and patches overview without destroying #tv-tape", () => {
  const src = read("app.js");
  assert.match(src, /aria-sort="' \+ ariaSort \+ '"[^>]*><button type="button" class="ov-sort-btn" data-sort="/);
  assert.match(src, /<button type="button" class="ov-stock-btn" data-view="/);
  assert.match(src, /if \(name === "cmpRange" && state\.tab === "overview"\)[\s\S]*patchOverviewCompare\(val\)/);
  assert.match(src, /else if \(t\.hasAttribute\("data-sort"\)\)[\s\S]*patchOverviewTable\(k\)/);
  assert.match(src, /<div class="em-dialog wl-dialog" role="dialog" aria-modal="true" aria-label="管理自选股">/);
  assert.match(src, /class="wl-msg ' \+ \(wlMsg\.kind === "err" \? "is-err" : "is-ok"\) \+ '" role="status"/);

  const lq = read("livequote.js");
  assert.match(lq, /typeof SD\.refreshOverviewDom === "function"\)\s*SD\.refreshOverviewDom\(\)/);
});

test("kline.js removes aria-live=polite from high-frequency #kx-readout", () => {
  const src = read("kline.js");
  assert.ok(!src.includes('id="kx-readout" aria-live="polite"'));
  assert.ok(src.includes('id="kx-readout"'));
});

test("search.js removes legacy kline dead code, syncs aria-activedescendant, separates role=listbox, and guards .chip-x keydown", () => {
  const src = read("search.js");
  assert.ok(!src.includes("function drawKline("), "dead drawKline should be removed");
  assert.ok(!src.includes("function readoutText("), "dead readoutText should be removed");
  assert.ok(!src.includes("function loadKline("), "dead loadKline should be removed");
  assert.ok(!src.includes("var dynState"), "dead dynState should be removed");
  assert.match(src, /aria-controls="sd-listbox"/);
  assert.match(src, /<div id="sd-listbox" role="listbox"/);
  assert.match(src, /setAttribute\("aria-activedescendant",\s*"sd-opt-" \+ search\.active\)/);
  assert.match(src, /removeAttribute\("aria-activedescendant"\)/);
  assert.match(src, /if \(e\.target && e\.target\.closest && e\.target\.closest\("button,a"\)\) return;/);
});

test("screener.js removes nested role=button on .sc-card, adds filter ARIA, restores toggle focus, and closes drop via document click", () => {
  const src = read("screener.js");
  assert.ok(!src.includes('<article class="sc-card\' + (expanded ? " is-expanded" : "") + \'" data-sc-open="\' + esc(sym) + \'" tabindex="0" role="button"'));
  assert.match(src, /<button type="button" class="sc-open-hint" data-sc-open=/);
  assert.match(src, /data-sc-res-toggle="1" aria-expanded=/);
  assert.match(src, /id="sc-search-input"[^>]*aria-label=/);
  assert.match(src, /class="sc-pills sc-cf-pills" role="group" aria-label=/);
  assert.match(src, /data-sc-cf="[^"]*" aria-pressed=/);
  assert.match(src, /nextCard\.querySelector\("\[data-sc-toggle\]"\)/);
  assert.match(src, /window\._scDocClickBound/);
});

test("today.js captures and restores active control focus across redrawIfActive", () => {
  const src = read("today.js");
  assert.match(src, /function captureTodayFocus\(\)/);
  assert.match(src, /function restoreTodayFocus\(snap\)/);
  assert.match(src, /var focusSnap = captureTodayFocus\(\);\s*hostEl\.innerHTML = renderHtml\(\);\s*restoreTodayFocus\(focusSnap\);/);
});

test("all remaining modals use handleModalKeydown focus trap and inner .em-dialog ARIA", () => {
  for (const f of ["portfolio.js", "macro-calendar.js", "earnings.js", "fomc.js", "cpi.js", "pce.js", "nfp.js", "refresh.js"]) {
    const src = read(f);
    assert.ok(src.includes("handleModalKeydown"), `${f} should delegate modal keydown to handleModalKeydown`);
  }
  const pf = read("portfolio.js");
  assert.match(pf, /class="em-dialog wl-dialog pf-dialog" role="dialog" aria-modal="true"/);
  assert.match(pf, /id="pf-msg"[^>]*role="status"/);

  const mc = read("macro-calendar.js");
  assert.ok(!mc.includes('modalEl.setAttribute("role", "dialog")'));
  assert.match(mc, /<div class="em-dialog" role="dialog" aria-modal="true" aria-labelledby="mc-modal-title">/);
});

test("screener.js executes renderScreener + card rendering at runtime without ReferenceError on SD", async () => {
  const src = read("screener.js");
  const appEl = makeEl("div");
  const doc = {
    documentElement: makeEl("html"),
    body: makeEl("body"),
    activeElement: null,
    createElement: (tag) => makeEl(tag),
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const screenerPayload = {
    updatedAt: "2026-12-30T00:00:00Z",
    universeUsCount: 1,
    coveredCount: 1,
    rows: [["NVDA", "0001045810", "NASDAQ", "3674", "Semiconductors", 1000000000, 900000000, 5000000000, 2000000000, 3500000000, 100000000, 500000000, 0.25, "FY2026", "2026-01-25", "10-K", "0001045810-26-000001", "nvda-20260125.htm", 100000000, 10000000, 50000000, "USD"]],
  };
  const universePayload = { rows: [["NVDA", "英伟达", "NVIDIA Corp", "NASDAQ", "US"]] };
  const win = {
    document: doc,
    localStorage: makeStorage(),
    setTimeout,
    clearTimeout,
    StockDashHooks: {},
    StockDash: {
      state: { tab: "screener", config: { watchlist: [{ ticker: "NVDA" }] } },
      safeUrl: (u) => (/^https?:\/\//i.test(u || "") ? u : "#"),
      fetchJson: (url) => Promise.resolve(url.includes("universe") ? universePayload : screenerPayload),
    },
    fetch: (url) => Promise.resolve({
      ok: true,
      json: () => Promise.resolve(url.includes("universe") ? universePayload : screenerPayload),
    }),
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  win.StockDashHooks.renderScreener(appEl);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(!appEl.innerHTML.includes("公司筛选数据加载失败"), "screener should not fail with ReferenceError: " + appEl.innerHTML.slice(0, 200));
  assert.ok(appEl.innerHTML.includes("NVDA") && appEl.innerHTML.includes("https://www.sec.gov/"), "screener should render NVDA card with safe SEC link");
});

test("macro-calendar.js executes loadAll + render + modal keydown at runtime without ReferenceError on SD", async () => {
  const src = read("macro-calendar.js");
  const docListeners = new Map();
  const appEl = makeEl("div");
  const body = makeEl("body");
  const doc = {
    documentElement: makeEl("html"),
    body,
    activeElement: null,
    createElement: (tag) => makeEl(tag),
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    querySelector(sel) { return sel === "#app" ? appEl : null; },
    querySelectorAll() { return []; },
  };
  const payloads = {
    "data/fomc.json": {
      updatedAt: "2026-12-30T01:00:00Z",
      meetings: [{
        id: "fomc-2026-12",
        year: 2026,
        status: "upcoming",
        title: "2026年12月 FOMC",
        beijing: { beijingDate: "2026-12-31", beijingTime: "03:00", beijingIso: "2026-12-31T03:00:00+08:00" },
        statementUrl: "https://www.federalreserve.gov/newsevents/pressreleases/monetary20261230a.htm",
      }],
    },
    "data/nfp.json": { updatedAt: "2026-12-30T01:00:00Z", releases: [] },
    "data/cpi.json": { updatedAt: "2026-12-30T01:00:00Z", releases: [] },
    "data/pce.json": { updatedAt: "2026-12-30T01:00:00Z", releases: [] },
    "data/stocks.json": { updatedAt: "2026-12-30T01:00:00Z", stocks: [] },
  };
  let trapped = false;
  const win = {
    document: doc,
    localStorage: makeStorage(),
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval() {},
    StockDashHooks: {},
    StockDash: {
      state: { tab: "calendar", data: payloads["data/stocks.json"] },
      safeUrl: (u) => (/^https?:\/\//i.test(u || "") ? u : "#"),
      fmtBjTime: () => "2026-12-30 09:00",
      handleModalKeydown: () => { trapped = true; },
      fetchJson: (url) => Promise.resolve(payloads[url]),
    },
    fetch: (url) => Promise.resolve({ ok: true, json: () => Promise.resolve(payloads[url]) }),
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  win.StockDashHooks.renderMacro(appEl);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(!appEl.innerHTML.includes("加载失败"), "macro-calendar should render cleanly");
  assert.ok(appEl.innerHTML.includes("宏观"), "macro-calendar should render calendar UI");
  // Trigger modal open via document click on rendered data-mc-open ID and test Tab keydown without ReferenceError
  const mId = appEl.innerHTML.match(/data-mc-open="([^"]+)"/);
  assert.ok(mId && mId[1], "macro-calendar should render event card with data-mc-open");
  (docListeners.get("click") || []).forEach((fn) => fn({
    target: { closest: (sel) => (sel === "[data-mc-open]" ? { getAttribute: () => mId[1] } : null) },
  }));
  const modal = body.children.find((c) => c.id === "mc-modal");
  assert.ok(modal && !modal.hidden, "calendar modal should open");
  assert.ok(modal.innerHTML.includes('role="dialog"') && modal.innerHTML.includes("2026-12-30 09:00 UTC+8"), "calendar modal should render inner dialog and formatted Beijing time");
  (docListeners.get("keydown") || []).forEach((fn) => fn({ key: "Tab", preventDefault() {} }));
  assert.equal(trapped, true, "calendar modal keydown should invoke StockDash.handleModalKeydown");
});

test("screener.js supports switching to A-share market, CNY formatting, and CNINFO links without overwriting US cards", async () => {
  const src = read("screener.js");
  const appListeners = new Map();
  const appEl = makeEl("div");
  appEl.addEventListener = (ev, fn) => {
    if (!appListeners.has(ev)) appListeners.set(ev, []);
    appListeners.get(ev).push(fn);
  };
  const doc = {
    documentElement: makeEl("html"),
    body: makeEl("body"),
    activeElement: null,
    createElement: (tag) => makeEl(tag),
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const usPayload = {
    updatedAt: "2026-12-30T00:00:00Z",
    universeUsCount: 1,
    coveredCount: 1,
    rows: [["NVDA", "0001045810", "NASDAQ", "FY2026", "2026-01-25", 1000000000, 100000000, 900000000, 5000000000, 4000000000, 25.0, 2000000000, 3500000000, 70.0, 40.0, 1000000000, 8000000000, 2000000000, 6000000000, 25.0, 500000000, "", "", "2026-01-25"]],
  };
  const cnPayload = {
    updatedAt: "2026-12-30T00:00:00Z",
    universeCnCount: 2,
    coveredCount: 2,
    rows: [
      ["600519.SS", "600519", "SSE", "FY2025", "2025-12-31", 92460000000, 5200000000, 87260000000, 174144000000, 150560000000, 15.7, 86228000000, 86240000000, 159900000000, 91.8, 49.5, 169900000000, 298900000000, 56900000000, 242000000000, 19.0, "白酒Ⅱ", "2026-04-03", "2025-12-31"],
      ["300750.SZ", "300750", "SZSE", "FY2025", "2025-12-31", 133219982000, 42344558000, 90875424000, 362013000000, 400917000000, -9.7, 50745000000, 44993000000, 88480000000, 24.4, 14.0, 303512000000, 786658000000, 513201000000, 273457000000, 65.2, "电池", "2026-03-10", "2025-12-31"],
    ],
  };
  const universePayload = {
    rows: [
      ["NVDA", "英伟达", "NVIDIA Corp", "NASDAQ", "US"],
      ["600519.SS", "贵州茅台", "GZMT", "SSE", "CN"],
      ["300750.SZ", "宁德时代", "NDSD", "SZSE", "CN"],
    ],
  };
  const storage = makeStorage();
  storage.setItem("stockdash.screener.cards.v1", JSON.stringify(["NVDA"]));
  const win = {
    document: doc,
    localStorage: storage,
    setTimeout,
    clearTimeout,
    StockDashHooks: {},
    StockDash: {
      state: { tab: "screener", config: { watchlist: [] } },
      safeUrl: (u) => (/^https?:\/\//i.test(u || "") ? u : "#"),
      fetchJson: (url) => Promise.resolve(
        url.includes("universe") ? universePayload : (url.includes("cn_screener") ? cnPayload : usPayload)
      ),
    },
    fetch: (url) => Promise.resolve({
      ok: true,
      json: () => Promise.resolve(
        url.includes("universe") ? universePayload : (url.includes("cn_screener") ? cnPayload : usPayload)
      ),
    }),
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  win.StockDashHooks.renderScreener(appEl);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(appEl.innerHTML.includes("美股公司筛选") && appEl.innerHTML.includes("data-sc-market=\"CN\""), "should render market switcher on US view");

  // 切换到 A 股市场
  (appListeners.get("click") || []).forEach((fn) => fn({
    target: { closest: (sel) => (sel === "[data-sc-market]" ? { getAttribute: () => "CN" } : null) },
  }));
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(appEl.innerHTML.includes("A股公司筛选"), "should switch heading to A-share screener");
  assert.ok(appEl.innerHTML.includes("贵州茅台") && appEl.innerHTML.includes("白酒Ⅱ"), "should render A-share company card and industry");
  assert.ok(appEl.innerHTML.includes("¥924.6亿") || appEl.innerHTML.includes("¥1,332.2亿"), "should format A-share cashflow in CNY 亿");
  assert.ok(appEl.innerHTML.includes("https://www.cninfo.com.cn/"), "should include CNINFO official disclosure link");
  assert.deepEqual(JSON.parse(storage.getItem("stockdash.screener.cards.v1")), ["NVDA"], "US saved cards must remain intact");
});

test("screener.js renders A-share core business, latest margins, dividends, top5 holders (all/free) with period dedup, and 6M/12M SVG K-line", async () => {
  const src = read("screener.js");
  const appListeners = new Map();
  const appEl = makeEl("div");
  appEl.addEventListener = (ev, fn) => {
    if (!appListeners.has(ev)) appListeners.set(ev, []);
    appListeners.get(ev).push(fn);
  };
  const doc = {
    documentElement: makeEl("html"),
    body: makeEl("body"),
    activeElement: null,
    createElement: (tag) => makeEl(tag),
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const cnPayload = {
    updatedAt: "2026-12-30T00:00:00Z",
    universeCnCount: 1,
    coveredCount: 1,
    rows: [
      ["600519.SS", "600519", "SSE", "FY2025", "2025-12-31", 61522204989, 3127594916, 58394610073, 172054171891, 174144069958, -1.2, 82320067102, 82293107655, 157161894320, 91.2, 47.8, 51690610946, 303834844021, 49875590112, 253959253909, 16.4, "白酒Ⅱ", "2026-04-17", "2025-12-31"],
    ],
  };
  const universePayload = {
    rows: [["600519.SS", "贵州茅台", "GZMT", "SSE", "CN"]],
  };
  const klineDays = [];
  for (let i = 0; i < 240; i++) {
    const dt = new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString().slice(0, 10);
    const base = 1400 + i * 0.5;
    klineDays.push([dt, String(base), String(base + 5), String(base + 10), String(base - 5), "20000"]);
  }
  const mockFetch = (url) => {
    let payload = {};
    if (url.includes("universe")) payload = universePayload;
    else if (url.includes("cn_screener")) payload = cnPayload;
    else if (url.includes("RPT_F10_BASIC_ORGINFO")) {
      payload = { success: true, result: { data: [{ SECURITY_CODE: "600519", MAIN_BUSINESS: "茅台酒及系列酒的生产与销售" }] } };
    } else if (url.includes("RPT_F10_FN_MAINOP")) {
      payload = {
        success: true,
        result: {
          data: [
            { REPORT_DATE: "2026-09-30 00:00:00", MAINOP_TYPE: "2", ITEM_NAME: "茅台酒", MBI_RATIO: 0.8622 },
            { REPORT_DATE: "2026-09-30 00:00:00", MAINOP_TYPE: "2", ITEM_NAME: "其中:飞天茅台", MBI_RATIO: 0.65 },
            { REPORT_DATE: "2026-09-30 00:00:00", MAINOP_TYPE: "2", ITEM_NAME: "系列酒", MBI_RATIO: 0.1378 },
          ],
        },
      };
    } else if (url.includes("RPT_F10_FINANCE_MAINFINADATA")) {
      payload = {
        success: true,
        result: {
          data: [{ REPORT_DATE: "2026-09-30 00:00:00", REPORT_TYPE: "三季报", XSMLL: 89.58, XSJLL: 50.94, TOTALOPERATEREVE: 133283652508, PARENTNETPROFIT: 64467425981 }],
        },
      };
    } else if (url.includes("RPT_SHAREBONUS_DET")) {
      payload = {
        success: true,
        result: {
          data: [
            { REPORT_DATE: "2026-09-30 00:00:00", IMPL_PLAN_PROFILE: "10派256.00元(含税,扣税后230.40元)", PRETAX_BONUS_RMB: 256, EX_DIVIDEND_DATE: "2026-12-18 00:00:00", ASSIGN_PROGRESS: "实施分配" },
            { REPORT_DATE: "2026-06-30 00:00:00", IMPL_PLAN_PROFILE: "预披露", PRETAX_BONUS_RMB: null, EX_DIVIDEND_DATE: null, ASSIGN_PROGRESS: "预披露" },
            { REPORT_DATE: "2025-12-31 00:00:00", IMPL_PLAN_PROFILE: "10派280.2423元(含税)", PRETAX_BONUS_RMB: 280.2423, EX_DIVIDEND_DATE: "2026-06-26 00:00:00", ASSIGN_PROGRESS: "实施分配" },
          ],
        },
      };
    } else if (url.includes("RPT_F10_EH_HOLDERS")) {
      // 模拟临时变动公告仅 2 条 + 完整季报 5 条，验证不会混期重复相加
      payload = {
        success: true,
        result: {
          data: [
            { END_DATE: "2026-12-24 00:00:00", HOLDER_RANK: 1, HOLDER_NAME: "茅台集团", HOLD_NUM_RATIO: 54.5 },
            { END_DATE: "2026-12-24 00:00:00", HOLDER_RANK: 2, HOLDER_NAME: "贵州国资", HOLD_NUM_RATIO: 4.56 },
            { END_DATE: "2026-09-30 00:00:00", HOLDER_RANK: 1, HOLDER_NAME: "茅台集团", HOLD_NUM_RATIO: 54.5 },
            { END_DATE: "2026-09-30 00:00:00", HOLDER_RANK: 2, HOLDER_NAME: "贵州国资", HOLD_NUM_RATIO: 4.56 },
            { END_DATE: "2026-09-30 00:00:00", HOLDER_RANK: 3, HOLDER_NAME: "香港中央结算", HOLD_NUM_RATIO: 6.1 },
            { END_DATE: "2026-09-30 00:00:00", HOLDER_RANK: 4, HOLDER_NAME: "上证50ETF", HOLD_NUM_RATIO: 1.8 },
            { END_DATE: "2026-09-30 00:00:00", HOLDER_RANK: 5, HOLDER_NAME: "沪深300ETF", HOLD_NUM_RATIO: 1.2 },
          ],
        },
      };
    } else if (url.includes("RPT_F10_EH_FREEHOLDERS")) {
      payload = {
        success: true,
        result: {
          data: [
            { END_DATE: "2026-09-30 00:00:00", HOLDER_RANK: 1, HOLDER_NAME: "茅台集团", FREE_HOLDNUM_RATIO: 54.5 },
            { END_DATE: "2026-09-30 00:00:00", HOLDER_RANK: 2, HOLDER_NAME: "香港中央结算", FREE_HOLDNUM_RATIO: 6.5 },
            { END_DATE: "2026-09-30 00:00:00", HOLDER_RANK: 3, HOLDER_NAME: "贵州国资", FREE_HOLDNUM_RATIO: 4.56 },
            { END_DATE: "2026-09-30 00:00:00", HOLDER_RANK: 4, HOLDER_NAME: "上证50ETF", FREE_HOLDNUM_RATIO: 1.8 },
            { END_DATE: "2026-09-30 00:00:00", HOLDER_RANK: 5, HOLDER_NAME: "招商白酒", FREE_HOLDNUM_RATIO: 0.9 },
          ],
        },
      };
    } else if (url.includes("gtimg.cn")) {
      payload = { code: 0, data: { sh600519: { qfqday: klineDays } } };
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
  };

  const storage = makeStorage();
  storage.setItem("stockdash.screener.market.v1", "CN");
  storage.setItem("stockdash.screener.cn.cards.v1", JSON.stringify(["600519.SS"]));
  const win = {
    document: doc,
    localStorage: storage,
    sessionStorage: makeStorage(),
    setTimeout,
    clearTimeout,
    StockDashHooks: {},
    StockDash: {
      state: { tab: "screener", config: { watchlist: [] } },
      safeUrl: (u) => (/^https?:\/\//i.test(u || "") ? u : "#"),
      fetchJson: (url) => mockFetch(url).then((r) => r.json()),
    },
    fetch: mockFetch,
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  win.StockDashHooks.renderScreener(appEl);
  await new Promise((r) => setTimeout(r, 60));

  // 触发一次切换（如展开 Top5 股东明细）迫使整卡片重绘，核验主视图和子面板数据
  (appListeners.get("click") || []).forEach((fn) => fn({
    stopPropagation() {},
    target: {
      closest: (sel) => (sel === "[data-sc-panel]" ? { getAttribute: (k) => (k === "data-sc-panel" ? "holders" : "600519.SS") } : null),
    },
  }));
  assert.ok(appEl.innerHTML.includes("茅台酒及系列酒的生产与销售"), "should display core business");
  assert.ok(appEl.innerHTML.includes("茅台酒") && appEl.innerHTML.includes("86.2%") && !appEl.innerHTML.includes("其中:飞天茅台"), "should filter out 其中: sub-items in revenue breakdown");
  assert.ok(appEl.innerHTML.includes("2026三季报") && appEl.innerHTML.includes("89.6%") && appEl.innerHTML.includes("50.9%"), "should display latest quarterly gross and net margins");
  assert.ok(appEl.innerHTML.includes("10派256元") && appEl.innerHTML.includes("近12月股息率"), "should display latest dividend and TTM yield");
  assert.ok(appEl.innerHTML.includes("68.16%"), "should sum 2026-09-30 top 5 holders without mixing 2026-12-24 partial notice");

  // 切换流通股东口径
  (appListeners.get("click") || []).forEach((fn) => fn({
    stopPropagation() {},
    target: {
      closest: (sel) => (sel === "[data-sc-hmode]" ? { getAttribute: (k) => (k === "data-sc-hmode" ? "free" : "600519.SS") } : null),
    },
  }));
  assert.ok(appEl.innerHTML.includes("68.26%") && appEl.innerHTML.includes("招商白酒"), "should switch to top5 free-float holders");

  // 切换到 6M/12M K 线并切 12M
  (appListeners.get("click") || []).forEach((fn) => fn({
    stopPropagation() {},
    target: {
      closest: (sel) => (sel === "[data-sc-panel]" ? { getAttribute: (k) => (k === "data-sc-panel" ? "kline" : "600519.SS") } : null),
    },
  }));
  assert.ok(appEl.innerHTML.includes("<svg class=\"sc-kl-svg\"") && appEl.innerHTML.includes("近6个月前复权日K线"), "should render 6M SVG K-line");

  (appListeners.get("click") || []).forEach((fn) => fn({
    stopPropagation() {},
    target: {
      closest: (sel) => (sel === "[data-sc-krange]" ? { getAttribute: (k) => (k === "data-sc-krange" ? "12M" : "600519.SS") } : null),
    },
  }));
  assert.ok(appEl.innerHTML.includes("近12个月前复权日K线"), "should switch K-line range to 12M");
});

test("screener.js renders US core business, latest margins, dividends, top5 13F/major holders with dedup, and 6M/12M USD SVG K-line", async () => {
  const src = read("screener.js");
  const appListeners = new Map();
  const appEl = makeEl("div");
  appEl.addEventListener = (ev, fn) => {
    if (!appListeners.has(ev)) appListeners.set(ev, []);
    appListeners.get(ev).push(fn);
  };
  const doc = {
    documentElement: makeEl("html"),
    body: makeEl("body"),
    activeElement: null,
    createElement: (tag) => makeEl(tag),
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const usPayload = {
    updatedAt: "2026-12-30T00:00:00Z",
    universeUsCount: 1,
    coveredCount: 1,
    rows: [
      ["NVDA", "0001045810", "NASDAQ", "FY2026", "2026-01-25", 102718000000, 6042000000, 96676000000, 215938000000, 130497000000, 65.5, 120067000000, 153463000000, 71.1, 55.6, 10605000000, 206803000000, 49510000000, 157293000000, 23.9, 18497000000, "0001045810-26-000021", "US-CA", "2026-01-25"],
    ],
  };
  const universePayload = {
    rows: [["NVDA", "英伟达", "NVIDIA Corp", "NASDAQ", "US"]],
  };
  const klineDays = [];
  for (let i = 0; i < 240; i++) {
    const dt = new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString().slice(0, 10);
    const base = 110 + i * 0.15;
    klineDays.push([dt, String(base), String(base + 1), String(base + 2), String(base - 1), "50000000"]);
  }
  const mockFetch = (url) => {
    if (url.includes("qt.gtimg.cn")) {
      return Promise.resolve({ ok: true, text: () => Promise.resolve('v_usNVDA="200~英伟达~NVDA.OQ~140.11";') });
    }
    let payload = {};
    if (url.includes("universe")) payload = universePayload;
    else if (url.includes("us_screener")) payload = usPayload;
    else if (url.includes("RPT_USF10_INFO_ORGPROFILE")) {
      payload = { success: true, result: { data: [{ BELONG_INDUSTRY: "半导体产品", ORG_PROFILE: "英伟达公司发明GPU并引领人工智能计算平台。" }] } };
    } else if (url.includes("RPT_USF10_INFO_PRODUCTSTRUCTURE")) {
      payload = {
        success: true,
        result: {
          data: [
            { REPORT_DATE: "2026-10-25 00:00:00", PRODUCT_NAME: "总计", MBI_RATIO: 1, IS_TOTAL: "1" },
            { REPORT_DATE: "2026-10-25 00:00:00", PRODUCT_NAME: "数据中心", MBI_RATIO: 0.9258, IS_TOTAL: "0" },
            { REPORT_DATE: "2026-10-25 00:00:00", PRODUCT_NAME: "边缘计算", MBI_RATIO: 0.0742, IS_TOTAL: "0" },
          ],
        },
      };
    } else if (url.includes("RPT_USF10_DATA_MAININDICATOR")) {
      payload = {
        success: true,
        result: {
          data: [{ REPORT_DATE: "2026-10-25 00:00:00", SALE_GPR: 74.9, TURNOVER: 293681000000, HOLDER_PROFIT: 183297000000, DPS_USD: 0.76, DIVIDEND_RATE: 0.55 }],
        },
      };
    } else if (url.includes("RPT_USF10_INFO_DIVIDEND")) {
      payload = {
        success: true,
        result: {
          data: [
            { EX_DIVIDEND_DATE: "2026-12-02 00:00:00", ASSIGN_TYPE: "Cash", PLAN_EXPLAIN: "每1股派0.25美元股息", ASSIGN_PERIOD: "2026季度分配" },
          ],
        },
      };
    } else if (url.includes("RPT_USF10_SH_ORGHOLDDETAILS")) {
      payload = {
        success: true,
        result: {
          data: [
            { REPORT_DATE: "2026-09-30 00:00:00", ORG_NAME: "Blackrock, Inc.", HOLD_RATIO: 8.05 },
            { REPORT_DATE: "2026-09-30 00:00:00", ORG_NAME: "Vanguard Capital", HOLD_RATIO: 6.39 },
            { REPORT_DATE: "2026-09-30 00:00:00", ORG_NAME: "State Street Corp", HOLD_RATIO: 4.25 },
            { REPORT_DATE: "2026-09-30 00:00:00", ORG_NAME: "Fmr Llc", HOLD_RATIO: 3.87 },
            { REPORT_DATE: "2026-09-30 00:00:00", ORG_NAME: "Geode Capital", HOLD_RATIO: 2.55 },
          ],
        },
      };
    } else if (url.includes("RPT_PCUSF10_STOCK_HOLDERS")) {
      // 验证同名股东/董事不重复累加
      payload = {
        success: true,
        result: {
          data: [
            { END_DATE: "2026-03-23 00:00:00", HOLDER_NAME: "BlackRock, Inc.", TOTAL_EQUITY_RATIO: 7.43, EQUITY_TYPE: "股东" },
            { END_DATE: "2026-03-23 00:00:00", HOLDER_NAME: "Jen-Hsun Huang", TOTAL_EQUITY_RATIO: 3.58, EQUITY_TYPE: "股东" },
            { END_DATE: "2026-03-23 00:00:00", HOLDER_NAME: "Jen-Hsun Huang", TOTAL_EQUITY_RATIO: 3.58, EQUITY_TYPE: "董事" },
          ],
        },
      };
    } else if (url.includes("usfqkline")) {
      payload = { code: 0, data: { "usNVDA.OQ": { qfqday: klineDays } } };
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
  };

  const storage = makeStorage();
  storage.setItem("stockdash.screener.market.v1", "US");
  storage.setItem("stockdash.screener.cards.v1", JSON.stringify(["NVDA"]));
  const win = {
    document: doc,
    localStorage: storage,
    sessionStorage: makeStorage(),
    setTimeout,
    clearTimeout,
    StockDashHooks: {},
    StockDash: {
      state: { tab: "screener", config: { watchlist: [] } },
      safeUrl: (u) => (/^https?:\/\//i.test(u || "") ? u : "#"),
      fetchJson: (url) => mockFetch(url).then((r) => r.json()),
    },
    fetch: mockFetch,
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  win.StockDashHooks.renderScreener(appEl);
  await new Promise((r) => setTimeout(r, 60));

  (appListeners.get("click") || []).forEach((fn) => fn({
    stopPropagation() {},
    target: {
      closest: (sel) => (sel === "[data-sc-panel]" ? { getAttribute: (k) => (k === "data-sc-panel" ? "holders" : "NVDA") } : null),
    },
  }));
  assert.ok(appEl.innerHTML.includes("英伟达公司发明GPU"), "should display US core business");
  assert.ok(appEl.innerHTML.includes("数据中心") && appEl.innerHTML.includes("92.6%") && !appEl.innerHTML.includes(">总计<"), "should display US revenue breakdown without 总计");
  assert.ok(appEl.innerHTML.includes("74.9%") && appEl.innerHTML.includes("62.4%"), "should display latest US quarterly margins");
  assert.ok(appEl.innerHTML.includes("每股派$0.25") && appEl.innerHTML.includes("0.55%"), "should display US dividend and TTM yield");
  assert.ok(appEl.innerHTML.includes("25.11%") && appEl.innerHTML.includes("Blackrock, Inc."), "should sum top5 13F institutions");

  // 切换至 DEF 14A 主要股东，验证 Jen-Hsun Huang 不重复累加 (7.43 + 3.58 = 11.01)
  (appListeners.get("click") || []).forEach((fn) => fn({
    stopPropagation() {},
    target: {
      closest: (sel) => (sel === "[data-sc-hmode]" ? { getAttribute: (k) => (k === "data-sc-hmode" ? "major" : "NVDA") } : null),
    },
  }));
  assert.ok(appEl.innerHTML.includes("11.01%") && appEl.innerHTML.includes("Jen-Hsun Huang"), "should deduplicate duplicate shareholder/director entries");

  // 切换到美股 6M/12M SVG K 线
  (appListeners.get("click") || []).forEach((fn) => fn({
    stopPropagation() {},
    target: {
      closest: (sel) => (sel === "[data-sc-panel]" ? { getAttribute: (k) => (k === "data-sc-panel" ? "kline" : "NVDA") } : null),
    },
  }));
  assert.ok(appEl.innerHTML.includes('<svg class="sc-kl-svg"') && appEl.innerHTML.includes("$14"), "should render USD SVG K-line");
});

test("search.js parseQuotes maps US PB to f[51] (not EPS f[47]), HK PB to f[58] (not yield f[47]), and CN PB to f[46]", () => {
  const src = read("search.js");
  const storage = makeStorage();
  const dummyEl = {
    innerHTML: "",
    hidden: false,
    className: "",
    value: "",
    style: {},
    setAttribute() {},
    removeAttribute() {},
    addEventListener() {},
    appendChild() {},
    insertBefore() {},
    contains: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const win = {
    StockDash: {
      state: { stocks: [], tab: "overview", view: "ALL" },
      render() {},
      saveLayout() {},
      findStock: () => null,
      baseStockMap: () => ({}),
      fetchJson: () => Promise.resolve({}),
    },
    StockDashHooks: {},
    localStorage: storage,
    document: {
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
      createElement: () => ({ ...dummyEl }),
      addEventListener() {},
      activeElement: null,
    },
    addEventListener() {},
    scrollTo() {},
    setTimeout,
    clearTimeout,
    TextDecoder,
    AbortController,
    URLSearchParams,
    console,
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  const parseQuotes = win.StockDashHooks._parseQuotes;
  assert.equal(typeof parseQuotes, "function", "search.js should expose _parseQuotes hook");

  // 构造与腾讯 qt.gtimg.cn 实测字段位一致的样本（US: f[47]=EPS 8.98, f[51]=PB 44.08；HK: f[47]=股息率 1.52, f[58]=PB 2.26；CN: f[46]=PB 8.19）
  const usFields = new Array(65).fill("");
  usFields[1] = "苹果"; usFields[2] = "AAPL.OQ"; usFields[3] = "339.98"; usFields[4] = "343.40"; usFields[5] = "342.28"; usFields[6] = "27782067";
  usFields[30] = "2026-12-30 16:00:01"; usFields[31] = "-3.42"; usFields[32] = "-1.00"; usFields[33] = "343.18"; usFields[34] = "338.12"; usFields[35] = "USD";
  usFields[38] = "0.19"; usFields[39] = "37.86"; usFields[44] = "49375.67"; usFields[45] = "49406.51"; usFields[47] = "8.98"; usFields[48] = "360.83"; usFields[49] = "242.57"; usFields[51] = "44.08";

  const hkFields = new Array(76).fill("");
  hkFields[1] = "腾讯控股"; hkFields[2] = "00700"; hkFields[3] = "350.600"; hkFields[4] = "352.800"; hkFields[5] = "350.000"; hkFields[6] = "11393768.0";
  hkFields[30] = "2026/12/31 11:59:59"; hkFields[31] = "-2.200"; hkFields[32] = "-0.62"; hkFields[33] = "354.400"; hkFields[34] = "346.400";
  hkFields[37] = "3980608732.42"; hkFields[39] = "12.80"; hkFields[43] = "2.27"; hkFields[44] = "31871.50"; hkFields[45] = "31871.50";
  hkFields[47] = "1.52"; hkFields[48] = "633.700"; hkFields[49] = "333.000"; hkFields[58] = "2.26"; hkFields[60] = "100"; hkFields[75] = "HKD";

  const cnFields = new Array(55).fill("");
  cnFields[1] = "贵州茅台"; cnFields[2] = "600519"; cnFields[3] = "1568.00"; cnFields[4] = "1568.00"; cnFields[5] = "1567.90"; cnFields[6] = "28825";
  cnFields[30] = "20261231161459"; cnFields[31] = "0.00"; cnFields[32] = "0.00"; cnFields[33] = "1576.00"; cnFields[34] = "1555.88";
  cnFields[37] = "451342"; cnFields[38] = "0.23"; cnFields[39] = "23.86"; cnFields[43] = "1.28"; cnFields[44] = "19601.28"; cnFields[45] = "19601.28";
  cnFields[46] = "8.19"; cnFields[47] = "1724.80"; cnFields[48] = "1411.20";

  const payload = `v_usAAPL="${usFields.join("~")}";v_hk00700="${hkFields.join("~")}";v_sh600519="${cnFields.join("~")}";`;
  const parsed = parseQuotes(payload);
  assert.equal(parsed.usAAPL.pb, 44.08, "US PB must come from f[51], not EPS f[47]");
  assert.equal(parsed.usAAPL.eps, 8.98, "US EPS should come from f[47]");
  assert.equal(parsed.hk00700.pb, 2.26, "HK PB must come from f[58], not dividend yield f[47]");
  assert.equal(parsed.sh600519.pb, 8.19, "CN PB must come from f[46]");
});

test("livequote.js exposes market-aware timeliness labels distinguishing HK 15m delay, US regular hours, and CN real-time", () => {
  const src = read("livequote.js");
  const win = { StockDash: {}, setTimeout, clearTimeout, TextDecoder, AbortController };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  const LQ = win.StockLiveQuotes;
  assert.equal(LQ.labelFor("0700.HK"), "延迟报价（约15分）· 腾讯证券");
  assert.equal(LQ.shortTagFor("0700.HK"), "延迟15分");
  assert.equal(LQ.labelFor("NVDA"), "常规盘报价 · 腾讯证券");
  assert.equal(LQ.shortTagFor("NVDA"), "常规盘");
  assert.equal(LQ.labelFor("600519.SS"), "即时报价 · 腾讯证券");
  assert.equal(LQ.shortTagFor("600519.SS"), "实时");
});

test("livequote.js _parseExtended parses PRE_MKT/POST_MKT with comma prices, suppresses REG_MKT, and tolerates invalid symbols", () => {
  const src = read("livequote.js");
  const win = { StockDash: {}, setTimeout, clearTimeout, TextDecoder, AbortController };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  const parseExt = win.StockLiveQuotes._parseExtended;
  assert.equal(typeof parseExt, "function");

  const parsed = parseExt({
    FormattedQuoteResult: {
      FormattedQuote: [
        {
          symbol: "NVDA",
          code: 0,
          curmktstatus: "PRE_MKT",
          ExtendedMktQuote: {
            type: "PRE_MKT",
            last: "135.70",
            change: "-0.97",
            change_pct: "-0.71%",
            last_timedate: "6:57 AM EST",
            last_time: "2026-12-31T06:57:07.529-0500",
            volume_alt: "2.7M"
          }
        },
        {
          symbol: "BRK.A",
          code: 0,
          curmktstatus: "POST_MKT",
          ExtendedMktQuote: {
            type: "POST_MKT",
            last: "886,260.00",
            change: "+1,200.50",
            change_pct: "+0.14%",
            last_timedate: "4:15 PM EST",
            volume: "120"
          }
        },
        {
          symbol: "AAPL",
          code: 0,
          curmktstatus: "REG_MKT",
          ExtendedMktQuote: {
            type: "PRE_MKT",
            last: "338.70",
            change: "-1.28",
            change_pct: "-0.38%"
          }
        },
        {
          symbol: "ZZZZBAD",
          code: 1
        }
      ]
    }
  });

  assert.equal(parsed.NVDA.type, "PRE_MKT");
  assert.equal(parsed.NVDA.label, "盘前");
  assert.equal(parsed.NVDA.price, 135.7);
  assert.equal(parsed.NVDA.change, -0.97);
  assert.equal(parsed.NVDA.pct, -0.71);
  assert.equal(parsed.NVDA.volume, "2.7M");
  assert.equal(parsed["BRK.A"].type, "POST_MKT");
  assert.equal(parsed["BRK.A"].label, "盘后");
  assert.equal(parsed["BRK.A"].price, 886260);
  assert.equal(parsed["BRK.A"].change, 1200.5);
  assert.equal(parsed.AAPL, null, "REG_MKT must suppress stale morning PRE_MKT quote");
  assert.equal(parsed.ZZZZBAD, null);

  // 单对象响应兼容
  const single = parseExt({
    FormattedQuoteResult: {
      FormattedQuote: {
        symbol: "TSLA",
        code: 0,
        curmktstatus: "PRE_MKT",
        ExtendedMktQuote: { type: "PRE_MKT", last: "385.92", change: "-1.62", change_pct: "-0.42%", last_timedate: "6:56 AM EST" }
      }
    }
  });
  assert.equal(single.TSLA.price, 385.92);
});

test("livequote.js fetches CNBC extended quotes in parallel for US tickers and degrades gracefully on CNBC error", async () => {
  const src = read("livequote.js");
  const urls = [];
  const tencentBuf = new TextEncoder().encode(
    'v_usNVDA="200~NVIDIA~NVDA.OQ~136.67~140.11~140.38~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~2026-12-30 16:00:01~-3.44~-2.46~140.48~135.24~USD";' +
    'v_hk00700="100~TENCENT~00700~350.60~352.80~350.00~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~2026/12/31 11:59:59~-2.20~-0.62~354.40~346.40~350.60";'
  );
  let failCnbc = false;
  const win = {
    StockDash: { state: { tab: "overview" }, refreshOverviewDom() {} },
    setTimeout,
    clearTimeout,
    TextDecoder,
    AbortController,
    fetch: async (url) => {
      urls.push(String(url));
      if (String(url).includes("quote.cnbc.com")) {
        if (failCnbc) return { ok: false, status: 503 };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            FormattedQuoteResult: {
              FormattedQuote: {
                symbol: "NVDA",
                code: 0,
                curmktstatus: "PRE_MKT",
                ExtendedMktQuote: { type: "PRE_MKT", last: "135.70", change: "-0.97", change_pct: "-0.71%", last_timedate: "6:57 AM EST", volume_alt: "2.7M" }
              }
            }
          })
        };
      }
      return { ok: true, status: 200, arrayBuffer: async () => tencentBuf.buffer };
    }
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  const LQ = win.StockLiveQuotes;

  await LQ.refresh(["NVDA", "0700.HK"]);
  const cnbcUrl = urls.find((u) => u.includes("quote.cnbc.com"));
  assert.ok(cnbcUrl && cnbcUrl.includes("symbols=NVDA") && !cnbcUrl.includes("0700"), "CNBC should only query US tickers");
  assert.equal(LQ.get("NVDA").price, 136.67, "regular price must stay intact");
  assert.equal(LQ.getExtended("NVDA").price, 135.7);
  assert.equal(LQ.getExtended("NVDA").label, "盘前");
  assert.equal(LQ.getExtended("0700.HK"), null);

  // CNBC 报错时不应破坏腾讯常规盘报价
  failCnbc = true;
  await LQ.refresh(["NVDA"]);
  assert.equal(LQ.get("NVDA").price, 136.67);
});

test("livequote.js prefers CNBC realTime=true regular quote for US stocks, falls back to Tencent on failure, and switches 10s/60s by market session", async () => {
  const src = read("livequote.js");
  const storage = makeStorage();
  const tencentBuf = new TextEncoder().encode(
    'v_usNVDA="200~NVIDIA~NVDA.OQ~134.80~136.67~135.45~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~2026-12-31 15:59:50~-1.87~-1.37~136.64~133.91~USD";'
  );
  let failCnbc = false;
  const win = {
    StockDash: { state: { tab: "overview" }, refreshOverviewDom() {} },
    localStorage: storage,
    setTimeout,
    clearTimeout,
    TextDecoder,
    AbortController,
    Intl,
    fetch: async (url) => {
      if (String(url).includes("quote.cnbc.com")) {
        if (failCnbc) return { ok: false, status: 502 };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            FormattedQuoteResult: {
              FormattedQuote: {
                symbol: "NVDA",
                code: 0,
                realTime: "true",
                curmktstatus: "REG_MKT",
                currencyCode: "USD",
                last: "134.85",
                previous_day_closing: "136.67",
                change: "-1.82",
                change_pct: "-1.33%",
                last_time: "2026-12-31T16:00:00.000-0500",
                timeZone: "EST"
              }
            }
          })
        };
      }
      return { ok: true, status: 200, arrayBuffer: async () => tencentBuf.buffer };
    }
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  const LQ = win.StockLiveQuotes;

  await LQ.refresh(["NVDA"]);
  const q = LQ.get("NVDA");
  assert.equal(q.source, "cnbc");
  assert.equal(q.realTime, true);
  assert.equal(q.price, 134.85);
  assert.equal(q.time, "2026-12-31 16:00:00 EST");
  assert.equal(LQ.labelFor("NVDA"), "实时报价 · CNBC");
  assert.equal(LQ.shortTagFor("NVDA"), "实时");

  // CNBC 失败时自动回退腾讯常规盘报价
  failCnbc = true;
  await LQ.refresh(["NVDA"]);
  const fb = LQ.get("NVDA");
  assert.equal(fb.source, "tencent");
  assert.equal(fb.price, 134.8);
  assert.equal(LQ.labelFor("NVDA"), "常规盘报价 · 腾讯证券");

  // 交易时段 10s vs 休市 60s 以及手动关闭高频 60s
  const usRegular = new Date("2026-12-31T15:00:00Z"); // 10:00 AM EST (Thu)
  const weekend = new Date("2027-01-02T15:00:00Z");   // Sat
  assert.equal(LQ.isFastMode(), true);
  assert.equal(LQ.isActiveMarketSession(usRegular), true);
  assert.equal(LQ.currentIntervalMs(usRegular), 10000);
  assert.equal(LQ.isActiveMarketSession(weekend), false);
  assert.equal(LQ.currentIntervalMs(weekend), 60000);

  LQ.setFastMode(false);
  assert.equal(LQ.isFastMode(), false);
  assert.equal(LQ.currentIntervalMs(usRegular), 60000);
  assert.equal(storage.getItem("stockdash.liveFast.v1"), "0");
});

test("livequote.js Finnhub WebSocket persists key, subscribes US tickers only, routes regular vs pre-market trades, and clears cleanly", async () => {
  const src = read("livequote.js");
  const storage = makeStorage();
  const sockets = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.closed = false;
      sockets.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; this.readyState = 3; if (this.onclose) this.onclose({ code: 1000 }); }
    triggerOpen() { this.readyState = 1; if (this.onopen) this.onopen(); }
    triggerMsg(obj) { if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) }); }
  }
  const tencentBuf = new TextEncoder().encode(
    'v_usNVDA="200~NVIDIA~NVDA.OQ~134.85~136.67~135.45~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~2026-12-31 16:00:00~-1.82~-1.33~136.64~133.91~USD";' +
    'v_hk00700="100~TENCENT~00700~350.60~352.80~350.00~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~2026/12/31 11:59:59~-2.20~-0.62~354.40~346.40~350.60";'
  );
  let modalStatusRefreshes = 0;
  const win = {
    StockDash: {
      state: { tab: "overview" },
      refreshOverviewDom() {},
      refreshFinnhubModalStatus() { modalStatusRefreshes++; }
    },
    localStorage: storage,
    WebSocket: FakeWebSocket,
    setTimeout,
    clearTimeout,
    TextDecoder,
    AbortController,
    Intl,
    fetch: async (url) => {
      if (String(url).includes("quote.cnbc.com")) return { ok: false, status: 503 };
      return { ok: true, status: 200, arrayBuffer: async () => tencentBuf.buffer };
    }
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  const LQ = win.StockLiveQuotes;

  await LQ.refresh(["NVDA", "0700.HK"]);
  assert.equal(LQ.getWsState().status, "off");
  assert.equal(sockets.length, 0);

  // 保存 Key 后建立连接并仅订阅美股 NVDA
  const beforeOpen = modalStatusRefreshes;
  LQ.setFinnhubKey("demo_key_123");
  assert.equal(storage.getItem("stockdash.finnhubKey.v1"), "demo_key_123");
  assert.equal(sockets.length, 1);
  assert.ok(sockets[0].url.includes("wss://ws.finnhub.io?token=demo_key_123"));
  sockets[0].triggerOpen();
  assert.equal(LQ.getWsState().status, "connected");
  assert.ok(modalStatusRefreshes > beforeOpen + 1, "should notify open Finnhub modal on WS state transitions");
  assert.deepEqual(sockets[0].sent, [{ type: "subscribe", symbol: "NVDA" }]);

  // 美股常规盘逐笔成交（10:00 AM EST = 15:00 UTC）更新主价并按 prevClose 重算涨跌幅
  const regTs = Date.parse("2026-12-31T15:00:00Z");
  sockets[0].triggerMsg({ type: "trade", data: [{ s: "NVDA", p: 138.00, t: regTs, v: 500 }] });
  const q = LQ.get("NVDA");
  assert.equal(q.source, "finnhub_ws");
  assert.equal(q.price, 138);
  assert.ok(Math.abs(q.change - (138 - 136.67)) < 1e-6);
  assert.equal(LQ.labelFor("NVDA"), "逐笔实时 · Finnhub");
  assert.equal(LQ.shortTagFor("NVDA"), "逐笔");

  // 美股盘前逐笔成交（06:55 AM EST = 11:55 UTC）仅更新 extended，不覆盖常规盘主价
  const preTs = Date.parse("2026-12-31T11:55:00Z");
  sockets[0].triggerMsg({ type: "trade", data: [{ s: "NVDA", p: 135.25, t: preTs, v: 200 }] });
  assert.equal(LQ.get("NVDA").price, 138, "pre-market trade must not overwrite regular price");
  const ext = LQ.getExtended("NVDA");
  assert.equal(ext.type, "PRE_MKT");
  assert.equal(ext.label, "盘前");
  assert.equal(ext.price, 135.25);
  assert.equal(ext.source, "Finnhub WS");

  // 认证错误应标记 error 并断开
  sockets[0].triggerMsg({ type: "error", msg: "Invalid API key" });
  assert.equal(LQ.getWsState().status, "error");
  assert.equal(sockets[0].closed, true);

  // 清除 Key 应删除本地存储并恢复 off
  LQ.setFinnhubKey("");
  assert.equal(storage.getItem("stockdash.finnhubKey.v1"), null);
  assert.equal(LQ.getWsState().status, "off");
});

test("today.js Market Pulse parses CNBC yields/UNCH and Tencent indices accurately and formats US10Y in bp", () => {
  const src = read("today.js");
  const storage = makeStorage();
  const win = {
    StockDash: {
      esc: (s) => String(s == null ? "" : s),
      isNum: (v) => typeof v === "number" && Number.isFinite(v),
      state: { tab: "overview", stocks: [] }
    },
    localStorage: storage,
    document: { addEventListener() {}, querySelector() { return null; } },
    setTimeout,
    clearTimeout,
    Intl
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  const ST = win.StockToday;
  assert.ok(ST && typeof ST.parsePulseCnbc === "function");

  const cnbcMap = ST.parsePulseCnbc({
    FormattedQuoteResult: {
      FormattedQuote: [
        { symbol: ".SPX", last: "7,265.61", change: "-65.83", change_pct: "-0.90%", curmktstatus: "REG_MKT", realTime: "true", last_timedate: "12/31/26 EST" },
        { symbol: "US10Y", last: "5.20%", change: "+0.144", change_pct: "+2.8481%", curmktstatus: "REG_MKT", realTime: "true", previous_day_closing: "5.056%" },
        { symbol: ".VIX", last: "17.69", change: "UNCH", change_pct: "UNCH", curmktstatus: "REG_MKT", realTime: "true" },
        { symbol: "CNH=", last: "6.6687", change: "-0.0002", change_pct: "-0.003%", curmktstatus: "REG_MKT", realTime: "true" }
      ]
    }
  });
  assert.equal(cnbcMap[".SPX"].price, 7265.61);
  assert.equal(cnbcMap[".SPX"].pct, -0.9);
  assert.equal(cnbcMap["US10Y"].price, 5.2);
  assert.equal(cnbcMap["US10Y"].change, 0.144);
  assert.equal(cnbcMap[".VIX"].pct, 0);
  assert.equal(cnbcMap["CNH="].price, 6.6687);

  // US10Y 必须按 bp 显示，避免误把相对涨跌幅当利率变动
  const yItem = ST.pulseItems.find((x) => x.id === "US10Y");
  const yDelta = ST.fmtPulseDelta(yItem, cnbcMap["US10Y"]);
  assert.equal(yDelta.text, "+14.4bp");
  assert.equal(yDelta.cls, "up");

  const vixItem = ST.pulseItems.find((x) => x.id === ".VIX");
  const vixDelta = ST.fmtPulseDelta(vixItem, cnbcMap[".VIX"]);
  assert.equal(vixDelta.text, "0.00%");
  assert.equal(vixDelta.cls, "");

  // 腾讯港A指数解析：沪深300实时，恒生延迟15分
  const tRaw =
    'v_sh000300="1~CSI300~000300~4120.50~4090.00~4100.00~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261231150000~30.50~0.75~4130~4085";' +
    'v_hkHSI="100~HSI~HSI~20150.20~20300.00~20200.00~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~2026/12/31 12:00:00~-149.80~-0.74~20320~20100";';
  const tMap = ST.parsePulseTencent(tRaw);
  assert.equal(tMap.sh000300.price, 4120.5);
  assert.equal(tMap.sh000300.pct, 0.75);
  assert.equal(tMap.sh000300.realTime, true);
  assert.equal(tMap.hkHSI.price, 20150.2);
  assert.equal(tMap.hkHSI.pct, -0.74);
  assert.equal(tMap.hkHSI.realTime, false);
});

test("kline.js resolves holding cost basis with currency guard and maps earnings dates across day/week/month bars", () => {
  const src = read("kline.js");
  const storage = makeStorage();
  const win = {
    localStorage: storage,
    StockPortfolio: {
      get(sym) {
        if (sym === "NVDA") return { shares: 100, avgCost: 118.5, currency: "USD" };
        if (sym === "0700.HK") return { shares: 200, avgCost: 340, currency: "USD" }; // 刻意制造币种不匹配
        return null;
      }
    },
    setTimeout,
    clearTimeout
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  const SK = win.StockKline;

  // 币种一致时自动读取持仓成本，不一致时拒绝叠加避免错币种画线
  const cNvda = SK.resolveCostBasis({ symbol: "NVDA" }, "USD");
  assert.equal(cNvda.avgCost, 118.5);
  assert.equal(cNvda.shares, 100);
  assert.equal(SK.resolveCostBasis({ symbol: "0700.HK" }, "HKD"), null);
  const cExplicit = SK.resolveCostBasis({ symbol: "AAPL", costBasis: { avgCost: 210, shares: 10, currency: "USD" } }, "USD");
  assert.equal(cExplicit.avgCost, 210);

  // 财报日标准化与去重
  const evs = SK.normalizeEvents([
    { date: "2026-11-17", label: "FY27 Q3", form: "8-K", title: "营收超预期" },
    { date: "2026-11-17", label: "", form: "10-Q", title: "" },
    { date: "bad-date", label: "无效" },
    { date: "2026-11-21", label: "周末发布", form: "8-K" } // 周六 -> 应吸附至周一 2026-11-23
  ]);
  assert.equal(evs.length, 2);
  assert.equal(evs[0].label, "FY27 Q3");

  // 日K映射：精确匹配 + 周末顺延吸附
  const dayBars = [
    { d: "2026-11-16" },
    { d: "2026-11-17" },
    { d: "2026-11-20" },
    { d: "2026-11-23" }
  ];
  const dayMap = SK.mapEventsToBars(evs, dayBars, "day");
  assert.equal(dayMap[1].length, 1);
  assert.equal(dayMap[1][0].date, "2026-11-17");
  assert.equal(dayMap[3].length, 1);
  assert.equal(dayMap[3][0].date, "2026-11-21");

  // 周K映射：同自然周匹配
  const wkBars = [{ d: "2026-11-20" }, { d: "2026-11-27" }];
  const wkMap = SK.mapEventsToBars(evs, wkBars, "week");
  assert.equal(wkMap[0].length, 2); // 11-17(周二) 与 11-21(周六) 同属 11-16 当周

  // 月K映射：同月匹配
  const moBars = [{ d: "2026-10-30" }, { d: "2026-11-30" }];
  const moMap = SK.mapEventsToBars(evs, moBars, "month");
  assert.equal(moMap[1].length, 2);
});

test("app.js extractEarningsEvents deduplicates 8-K vs 10-Q by quarter and handles non-SEC reportDate", () => {
  const appSrc = read("app.js");
  // 验证函数存在且通过正则检查核心去重契约，再加载真实 earnings_archive.json 做端到端验证
  assert.ok(appSrc.includes("function extractEarningsEvents("));
  const archive = JSON.parse(read("data/earnings_archive.json"));
  const stocksData = JSON.parse(read("data/stocks.json"));
  const nvda = stocksData.stocks.find((x) => x.ticker === "NVDA");
  const skh = stocksData.stocks.find((x) => x.ticker === "000660.KS");

  // 提取 extractEarningsEvents + parseYmdDay 在隔离上下文中直接验证真实数据
  const startIdx = appSrc.indexOf("var earningsArchiveCache = null;");
  const endIdx = appSrc.indexOf("function enrichKlineEvents(");
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const ctx = vm.createContext({});
  vm.runInContext(appSrc.slice(startIdx, endIdx), ctx);

  const nvdaEvs = ctx.extractEarningsEvents(nvda, archive);
  assert.ok(nvdaEvs.length >= 3, "NVDA should extract quarterly earnings release dates");
  const q3 = nvdaEvs.filter((e) => e.label === "FY27 Q3");
  assert.equal(q3.length, 1, "same quarter 8-K and 10-Q must deduplicate to 1 event");
  assert.equal(q3[0].date, "2026-11-17", "should prefer 8-K earnings release date over later 10-Q date");

  const skhEvs = ctx.extractEarningsEvents(skh, archive);
  assert.ok(skhEvs.some((e) => e.date === "2026-10-28"), "SK hynix press release date must be extracted");
});

test("portfolio.js supports multi-currency summary conversion, cash ratio, weighted-avg trades, realized P&L, and v1/v2 sync", () => {
  const src = read("portfolio.js");
  const storage = makeStorage();
  const win = {
    StockDash: {
      state: {
        stocks: [
          { ticker: "NVDA", name: "英伟达", currency: "USD", price: 140, dayPct: 2.0 },
          { ticker: "0700.HK", name: "腾讯控股", currency: "HKD", price: 390, dayPct: -1.0 }
        ],
        data: { fxRates: { USDHKD: 7.8, USDCNY: 7.0, USDKRW: 1350, updatedAt: "2027-01-01T10:00:00+08:00" } }
      },
      findStock(tk) { return this.state.stocks.find((x) => x.ticker === tk) || null; },
      baseStockMap() { return {}; },
      bjToday() { return "2027-01-01"; },
      render() {}
    },
    localStorage: storage,
    document: { addEventListener() {}, querySelector() { return null; } },
    TextEncoder,
    TextDecoder,
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    Intl
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  const P = win.StockPortfolio;

  // 1. 分批买入加权移动平均成本（含手续费）
  const b1 = P.recordTrade("NVDA", { side: "buy", shares: 100, price: 100, fee: 0, date: "2026-10-01" });
  assert.equal(b1.ok, true);
  assert.equal(b1.shares, 100);
  assert.equal(b1.avgCost, 100);

  const b2 = P.recordTrade("NVDA", { side: "buy", shares: 100, price: 120, fee: 20, date: "2026-11-01" });
  assert.equal(b2.ok, true);
  assert.equal(b2.shares, 200);
  assert.ok(Math.abs(b2.avgCost - 110.1) < 1e-6, "weighted avg cost should include fee: (10000+12020)/200 = 110.1");

  // 2. 超卖应被拒绝
  const badSell = P.recordTrade("NVDA", { side: "sell", shares: 250, price: 140 });
  assert.equal(badSell.ok, false);

  // 3. 部分卖出：计算已实现盈亏，均价保持不变
  const s1 = P.recordTrade("NVDA", { side: "sell", shares: 100, price: 130.1, fee: 10, date: "2026-12-01" });
  assert.equal(s1.ok, true);
  assert.equal(s1.closed, false);
  assert.equal(s1.shares, 100);
  assert.ok(Math.abs(s1.realized - 1990) < 1e-6, "(130.1 - 110.1)*100 - 10 = 1990");
  assert.ok(Math.abs(P.get("NVDA").avgCost - 110.1) < 1e-6);
  assert.equal(P.get("NVDA").trades.length, 3);

  // 4. 多币种持仓 + 现金仓位统一折算（USD / CNY）
  assert.equal(P.set("0700.HK", { shares: 200, avgCost: 350, currency: "HKD" }), true); // 市值 78,000 HKD = 10,000 USD
  assert.equal(P.setCashMap({ USD: 6000, CNY: 0, HKD: 0, KRW: 0 }), true);

  const groups = P.computeGroups();
  const sumUsd = P.computeSummary(groups, "USD");
  // NVDA 市值 100*140 = 14,000 USD; 0700.HK = 10,000 USD; 股票总计 24,000 USD + 现金 6,000 USD = 30,000 USD
  assert.ok(Math.abs(sumUsd.totalEquity - 24000) < 1e-4);
  assert.ok(Math.abs(sumUsd.totalCash - 6000) < 1e-4);
  assert.ok(Math.abs(sumUsd.totalAssets - 30000) < 1e-4);
  assert.ok(Math.abs(sumUsd.equityRatio - 80) < 1e-4);
  assert.ok(Math.abs(sumUsd.cashRatio - 20) < 1e-4);
  assert.ok(Math.abs(sumUsd.totalRealized - 1990) < 1e-4);

  // 切换汇总折算币种至 CNY（1 USD = 7.0 CNY -> 总资产 210,000 CNY）
  assert.equal(P.setBaseCurrency("CNY"), true);
  const sumCny = P.computeSummary(P.computeGroups());
  assert.equal(sumCny.baseCur, "CNY");
  assert.ok(Math.abs(sumCny.totalAssets - 210000) < 1e-3);

  // 5. 全部清仓 0700.HK：移除 0 股持仓并将已实现盈亏并入 closedRealized
  const sClose = P.recordTrade("0700.HK", { side: "sell", shares: 200, price: 389, fee: 0, date: "2027-01-01" });
  assert.equal(sClose.ok, true);
  assert.equal(sClose.closed, true);
  assert.equal(P.get("0700.HK"), null);
  assert.equal(P.getMeta().closedRealized.HKD, 7800); // 7800 HKD = 1000 USD
  const sumAfterClose = P.computeSummary(P.computeGroups(), "USD");
  assert.ok(Math.abs(sumAfterClose.totalRealized - 2990) < 1e-4, "1990 USD + 7800 HKD/7.8 = 2990 USD");

  // 6. v2 导出/导入与 v1 旧格式兼容
  const v2Pack = { v: 2, p: P.exportData(), m: P.exportMeta() };
  P.clearAll();
  P.setCashMap({ USD: 0, HKD: 0, CNY: 0, KRW: 0 });
  const r2 = P.importData(v2Pack, "replace");
  assert.equal(r2.ok, true);
  assert.equal(P.get("NVDA").shares, 100);
  assert.equal(P.getMeta().cash.USD, 6000);
  assert.equal(P.getMeta().closedRealized.HKD, 7800);

  // 旧版 v1 配置码仍可正常导入
  const r1 = P.importData({ v: 1, p: { AAPL: { shares: 10, avgCost: 200, currency: "USD" } } }, "replace");
  assert.equal(r1.ok, true);
  assert.equal(P.get("AAPL").shares, 10);
});

test("notes.js persists research plans, evaluates target/stop alerts with currency guard, and integrates with kline.js resolvePlanLevels", () => {
  const notesSrc = read("notes.js");
  const klineSrc = read("kline.js");
  const storage = makeStorage();
  const win = {
    StockDash: {
      state: { stocks: [{ ticker: "NVDA", name: "英伟达", currency: "USD", price: 150 }] },
      findStock(tk) { return this.state.stocks.find((x) => x.ticker === tk) || null; },
      baseStockMap() { return {}; },
      overviewMetricOf: (s) => ({ price: s.price, currency: s.currency }),
      withLiveQuote: (s, m) => m,
      bjToday() { return "2027-01-01"; },
      render() {}
    },
    localStorage: storage,
    document: { addEventListener() {}, querySelector() { return null; } },
    setTimeout,
    clearTimeout,
    Intl
  };
  win.window = win;
  const ctx = vm.createContext(win);
  vm.runInContext(notesSrc, ctx);
  vm.runInContext(klineSrc, ctx);

  const N = win.StockNotes;
  const K = win.StockKline;

  // 1. 写入研究计划并归一化港股代码
  assert.equal(N.set("NVDA", {
    stance: "bull",
    targetPrice: 180,
    stopPrice: 120,
    currency: "USD",
    thesis: "Blackwell 放量带动数据中心增长",
    catalysts: "下季财报指引",
    risks: "出口管制"
  }), true);
  assert.equal(N.set("700.HK", { stance: "hold", targetPrice: 450, stopPrice: 320, currency: "HKD", thesis: "广告与游戏稳健" }), true);
  assert.ok(N.get("0700.HK"), "HK ticker should normalize to 0700.HK");

  // 2. 触价预警计算（含币种隔离校验）
  const mid = N.evaluateAlert("NVDA", 150, "USD");
  assert.equal(mid.hitTarget, false);
  assert.equal(mid.hitStop, false);
  assert.ok(Math.abs(mid.targetPct - 20) < 1e-6);
  assert.ok(Math.abs(mid.stopPct - (-20)) < 1e-6);

  assert.equal(N.evaluateAlert("NVDA", 182, "USD").hitTarget, true);
  assert.equal(N.evaluateAlert("NVDA", 118, "USD").hitStop, true);
  assert.equal(N.evaluateAlert("NVDA", 182, "HKD"), null, "mismatched currency must not trigger false alert");

  // 3. 个股摘要条与 K 线目标/止损线读取
  const stripHtml = N.renderStockStrip({ ticker: "NVDA", name: "英伟达", currency: "USD", price: 150 });
  assert.ok(stripHtml.includes("重点看多") && stripHtml.includes("$180.00") && stripHtml.includes("$120.00"));
  assert.equal(K.indPref.showPlan, true);
  const plan = K.resolvePlanLevels({ symbol: "NVDA" }, "USD");
  assert.equal(plan.targetPrice, 180);
  assert.equal(plan.stopPrice, 120);
  assert.equal(K.resolvePlanLevels({ symbol: "NVDA" }, "HKD"), null, "currency mismatch must suppress K-line plan lines");

  // 4. 导出与导入（用于跨设备配置码）
  const exported = N.exportData();
  N.clearAll();
  assert.equal(N.get("NVDA"), null);
  const imp = N.importData(exported, "replace");
  assert.equal(imp.ok, true);
  assert.equal(imp.count, 2);
  assert.equal(N.get("NVDA").thesis, "Blackwell 放量带动数据中心增长");
});

test("compare.js normalizes US/HK/CN tickers, enforces 4-peer cap, parses Tencent PB/yield, and computes normalized return & max drawdown", () => {
  const src = read("compare.js");
  const storage = makeStorage();
  const win = {
    StockDash: { state: { stocks: [] }, findStock: () => null, baseStockMap: () => ({}), render() {} },
    localStorage: storage,
    document: { addEventListener() {}, querySelector() { return null; } },
    setTimeout,
    clearTimeout
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  const C = win.StockCompare;

  // 1. 代码规范化（美股 / 港股 / A 股）与 4 只上限校验
  assert.equal(C.normTicker("nvda"), "NVDA");
  assert.equal(C.normTicker("700.hk"), "0700.HK");
  assert.equal(C.normTicker("00700"), "0700.HK");
  assert.equal(C.normTicker("600519"), "600519.SS");
  assert.equal(C.normTicker("000858"), "000858.SZ");

  assert.equal(C.add("NVDA").ok, true);
  assert.equal(C.add("INTC").ok, true);
  assert.equal(C.add("0700.HK").ok, true);
  assert.equal(C.add("600519").ok, true);
  assert.equal(C.add("AAPL").ok, false, "should reject 5th peer beyond max 4");
  assert.equal(C.getList().length, 4);
  assert.equal(C.remove("INTC"), true);
  assert.equal(C.getList().length, 3);

  // 2. 腾讯美/港/A PB 与股息率解析一致性校验
  const usFields = new Array(55).fill("0");
  usFields[1] = "NVIDIA"; usFields[3] = "140.00"; usFields[32] = "2.50"; usFields[35] = "USD";
  usFields[39] = "45.2"; usFields[45] = "34000"; usFields[47] = "3.10"; usFields[48] = "150"; usFields[49] = "90"; usFields[51] = "52.4";
  const hkFields = new Array(62).fill("0");
  hkFields[1] = "TENCENT"; hkFields[3] = "400.00"; hkFields[32] = "-0.50"; hkFields[39] = "18.5";
  hkFields[45] = "37000"; hkFields[47] = "1.15"; hkFields[48] = "480"; hkFields[49] = "280"; hkFields[58] = "3.85"; hkFields[75] = "HKD";
  const cnFields = new Array(55).fill("0");
  cnFields[1] = "MOUTAI"; cnFields[3] = "1520.00"; cnFields[32] = "0.80"; cnFields[39] = "22.1";
  cnFields[45] = "19100"; cnFields[46] = "8.35";

  const parsed = C.parseTencentCompare(
    'v_usNVDA="' + usFields.join("~") + '";' +
    'v_hk00700="' + hkFields.join("~") + '";' +
    'v_sh600519="' + cnFields.join("~") + '";'
  );
  assert.equal(parsed.usNVDA.pb, 52.4);
  assert.equal(parsed.hk00700.pb, 3.85);
  assert.equal(parsed.hk00700.divYield, 1.15);
  assert.equal(parsed.sh600519.pb, 8.35);
  assert.equal(parsed.sh600519.hi52, null);

  // 3. 归一化收益与最大回撤计算
  const norm = C.buildNormalizedSeries([
    {
      ticker: "NVDA",
      name: "英伟达",
      bars: [
        { d: "2026-10-01", c: 100, h: 102, l: 98 },
        { d: "2026-10-02", c: 120, h: 125, l: 115 },
        { d: "2026-10-03", c: 96,  h: 110, l: 94 }, // 从峰值 120 回撤至 96 = -20%
        { d: "2026-10-04", c: 130, h: 132, l: 122 } // 累计收益 +30%
      ]
    },
    {
      ticker: "INTC",
      name: "英特尔",
      bars: [
        { d: "2026-10-01", c: 20, h: 21, l: 19 },
        { d: "2026-10-02", c: 22, h: 23, l: 20 },
        { d: "2026-10-03", c: 21, h: 22, l: 20.5 },
        { d: "2026-10-04", c: 24, h: 25, l: 23 }
      ]
    }
  ], "6M");
  assert.equal(norm.dates.length, 4);
  assert.equal(norm.series[0].pts[0].v, 0);
  assert.ok(Math.abs(norm.series[0].totalReturnPct - 30) < 1e-6);
  assert.ok(Math.abs(norm.series[0].maxDrawdownPct - (-20)) < 1e-6);
  assert.equal(norm.series[0].hi52, 132);
  assert.equal(norm.series[0].lo52, 94);
  assert.ok(Math.abs(norm.series[1].totalReturnPct - 20) < 1e-6);
});

test("portfolio.js records daily snapshots, protects manual snapshots, builds equity curve with benchmark alpha & max drawdown, and syncs snapshots in v2 pack", () => {
  const src = read("portfolio.js");
  const storage = makeStorage();
  const win = {
    StockDash: {
      state: {
        view: "overview",
        stocks: [{ ticker: "NVDA", name: "英伟达", currency: "USD", price: 150, dayPct: 1.5 }],
        data: { fxRates: { USDHKD: 7.8, USDCNY: 7.0, USDKRW: 1350, updatedAt: "2027-01-01T10:00:00+08:00" } }
      },
      findStock(tk) { return this.state.stocks.find((x) => x.ticker === tk) || null; },
      baseStockMap() { return {}; },
      bjToday() { return "2027-01-04"; },
      render() {}
    },
    localStorage: storage,
    document: { addEventListener() {}, querySelector() { return null; }, getElementById() { return null; } },
    TextEncoder,
    TextDecoder,
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    Intl
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  const P = win.StockPortfolio;

  // 1. 持仓 + 现金渲染总览时自动记录当日快照（100*150 + 5000 = 20,000 USD）
  assert.equal(P.set("NVDA", { shares: 100, avgCost: 120, currency: "USD" }), true);
  assert.equal(P.setCashMap({ USD: 5000, HKD: 0, CNY: 0, KRW: 0 }), true);
  const html1 = P.renderOverviewPanel();
  assert.ok(html1.includes("组合净值曲线") && html1.includes("已记录 1 天"), "should auto-record today's snapshot on overview render");
  const snaps1 = P.getSnapshots();
  assert.equal(snaps1.length, 1);
  assert.equal(snaps1[0].date, "2027-01-04");
  assert.equal(snaps1[0].totalAssets, 20000);
  assert.equal(snaps1[0].usdAssets, 20000);

  // 2. 手动补录历史快照（含跨币种 CNY 快照），再确认当日手动快照不会被自动快照覆盖
  assert.equal(P.upsertSnapshot({ date: "2026-12-28", baseCur: "USD", totalAssets: 16000, manual: true }), true);
  assert.equal(P.upsertSnapshot({ date: "2026-12-31", baseCur: "CNY", totalAssets: 168000, manual: true }), true); // 168000/7 = 24000 USD (峰值)
  assert.equal(P.upsertSnapshot({ date: "2027-01-02", baseCur: "USD", totalAssets: 18000, manual: true }), true); // 回撤 (18000-24000)/24000 = -25%
  assert.equal(P.upsertSnapshot({ date: "2027-01-04", baseCur: "USD", totalAssets: 20800, manual: true }), true); // 手动覆盖今日
  // 再次渲染总览，今日手动快照应受保护不被改回 20000
  const html2 = P.renderOverviewPanel();
  const todaySnap = P.getSnapshots().find((s) => s.date === "2027-01-04");
  assert.equal(todaySnap.totalAssets, 20800, "manual snapshot for today must not be overwritten by auto snapshot");
  assert.equal(todaySnap.manual, true);
  assert.ok(html2.includes('<svg class="pf-curve-svg"'), "overview should render SVG equity curve when >= 2 snapshots exist");

  // 3. 净值曲线数学验证：USD 统一归一化（不受 CNY 展示切换影响）、最大回撤、7日回溯对齐基准与 Alpha
  const benchBars = [
    { date: "2026-12-28", close: 500 },
    { date: "2026-12-31", close: 525 }, // +5%
    // 故意空缺 2027-01-02（周六），验证向前回溯到 2026-12-31（2天 <= 7天）
    { date: "2027-01-04", close: 550 }  // +10%
  ];
  const curve = P.buildEquityCurve(P.getSnapshots(), benchBars);
  assert.equal(curve.useUsd, true);
  assert.equal(curve.count, 4);
  assert.equal(curve.points[0].portPct, 0);
  // 起点 16000 -> 终点 20800 => +30.0%
  assert.ok(Math.abs(curve.portReturn - 30) < 1e-6, "portfolio return should be +30%");
  // 基准 500 -> 550 => +10.0%，Alpha = +20.0%
  assert.ok(Math.abs(curve.benchReturn - 10) < 1e-6, "benchmark return should be +10%");
  assert.ok(Math.abs(curve.alpha - 20) < 1e-6, "alpha should be +20%");
  // 2027-01-02 周末应回溯匹配到 2026-12-31 (close=525 => +5%)
  assert.ok(Math.abs(curve.points[2].benchPct - 5) < 1e-6, "weekend snapshot should snap back to prior trading bar within 7 days");
  // 最大回撤：24000 -> 18000 => -25%
  assert.ok(Math.abs(curve.maxDrawdown - (-25)) < 1e-6, "max drawdown should be -25%");

  // 4. 切换基准 & 删除快照 & v2 配置码往返同步快照
  assert.equal(P.setBenchmark("HSI"), true);
  assert.equal(P.getMeta().bench, "HSI");
  assert.equal(P.removeSnapshot("2027-01-02"), true);
  assert.equal(P.getSnapshots().length, 3);

  const pack = { v: 2, p: P.exportData(), m: P.exportMeta() };
  assert.equal(pack.m.snaps.length, 3);
  assert.equal(pack.m.bench, "HSI");
  // 模拟清空后导入
  P.removeSnapshot("2026-12-28");
  P.removeSnapshot("2026-12-31");
  P.removeSnapshot("2027-01-04");
  assert.equal(P.getSnapshots().length, 0);
  const imp = P.importData(pack, "replace");
  assert.equal(imp.ok, true);
  assert.equal(P.getSnapshots().length, 3);
  assert.equal(P.getMeta().bench, "HSI");
});

test("screener.js supports HKEX third market tab with live F10 core business, margins, HKD dividends, direct-holder dedup, and 6M/12M HKD K-line", async () => {
  const src = read("screener.js");
  const appListeners = new Map();
  const appEl = makeEl("div");
  appEl.addEventListener = (ev, fn) => {
    if (!appListeners.has(ev)) appListeners.set(ev, []);
    appListeners.get(ev).push(fn);
  };
  const doc = {
    documentElement: makeEl("html"),
    body: makeEl("body"),
    activeElement: null,
    createElement: (tag) => makeEl(tag),
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const hkPayload = {
    updatedAt: "2027-01-01T11:00:00Z",
    universeHkCount: 2,
    coveredCount: 2,
    periods: ["FY2025"],
    rows: [
      ["0700.HK", "00700", "HKEX", "FY2025", "2025-12-31", 303052000000, 25393000000, null, 751766000000, 660257000000, 13.9, 224842000000, 56.2, 30.6, 21.1, 141041000000, 2038986000000, 797921000000, 1154152000000, 39.1, "软件服务", 5.3, 1.51, "一般企业", 1],
      ["0005.HK", "00005", "HKEX", "FY2025", "2025-12-31", 209219260800, 32761236800, 176458024000, 452823411200, 448843696000, 0.9, 148321737600, null, 35.9, 11.0, 3042676145600, 22724349379200, 21278764198400, 1393283880000, 93.6, "银行", 5.8734, 4.8, "银行", 0],
    ],
  };
  const universePayload = {
    rows: [
      ["NVDA", "英伟达", "NVIDIA Corp", "NASDAQ", "US"],
      ["0700.HK", "腾讯控股", "TENCENT", "HKEX", "HK"],
      ["0005.HK", "汇丰控股", "HSBC HOLDINGS", "HKEX", "HK"],
    ],
  };
  const klineDays = [];
  for (let i = 0; i < 240; i++) {
    const dt = new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString().slice(0, 10);
    const base = 380 + i * 0.3;
    klineDays.push([dt, String(base), String(base + 4), String(base + 8), String(base - 3), "12000000"]);
  }
  const mockFetch = (url) => {
    let payload = {};
    if (url.includes("universe")) payload = universePayload;
    else if (url.includes("hk_screener")) payload = hkPayload;
    else if (url.includes("RPT_HKF10_INFO_ORGPROFILE")) {
      payload = { success: true, result: { data: [{ BELONG_INDUSTRY: "软件服务", MAIN_BUSINESS: "主要提供增值服务、网络广告及金融科技与企业服务" }] } };
    } else if (url.includes("RPT_HKF10_INFO_PRODUCTSTRUCTURE")) {
      payload = {
        success: true,
        result: {
          data: [
            { REPORT_DATE: "2026-09-30 00:00:00", PRODUCT_NAME_SIMPLE: "增值服务", MBI_RATIO: 0.4812, IS_TOTAL: "0" },
            { REPORT_DATE: "2026-09-30 00:00:00", PRODUCT_NAME_SIMPLE: "金融科技及企业服务", MBI_RATIO: 0.3125, IS_TOTAL: "0" },
          ],
        },
      };
    } else if (url.includes("RPT_HKF10_FN_MAININDICATOR")) {
      payload = {
        success: true,
        result: {
          data: [{ REPORT_DATE: "2026-09-30 00:00:00", REPORT_TYPE: "2026年三季报", GROSS_PROFIT_RATIO: 56.8, NET_PROFIT_RATIO: 31.2, DPS_HKD: 5.3, DIVIDEND_RATE: 1.51 }],
        },
      };
    } else if (url.includes("RPT_HKF10_INFO_DIVIDEND")) {
      payload = {
        success: true,
        result: {
          data: [
            { EX_DIVIDEND_DATE: "2026-05-15 00:00:00", ASSIGN_PERIOD: "2025末期", PLAN_EXPLAIN: "每股派港币5.3元", ASSIGN_PROGRESS: "实施分配", IS_DIVIDEND: "1" },
          ],
        },
      };
    } else if (url.includes("RPT_HKF10_EQUITYCHG_HOLDER")) {
      // 模拟直接股东 + 间接控制人重复披露（Advance Data Services 8.8522% 与 马化腾 8.8522%）
      payload = {
        success: true,
        result: {
          data: [
            { REPORT_DATE: "2026-06-30 00:00:00", HOLDER_NAME: "MIH Internet Holdings B.V.", TOTAL_SHARES_RATIO: 22.6043, HOLD_IDENTITY: "实益拥有人", IS_ZJ: "1" },
            { REPORT_DATE: "2026-06-30 00:00:00", HOLDER_NAME: "Advance Data Services Limited", TOTAL_SHARES_RATIO: 8.8522, HOLD_IDENTITY: "实益拥有人", IS_ZJ: "1" },
            { REPORT_DATE: "2026-06-30 00:00:00", HOLDER_NAME: "马化腾", TOTAL_SHARES_RATIO: 8.8522, HOLD_IDENTITY: "受控制企业权益", IS_ZJ: "0" },
          ],
        },
      };
    } else if (url.includes("hkfqkline")) {
      payload = { code: 0, data: { hk00700: { qfqday: klineDays } } };
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
  };

  const storage = makeStorage();
  storage.setItem("stockdash.screener.cards.v1", JSON.stringify(["NVDA"]));
  storage.setItem("stockdash.screener.market.v1", "HK");
  storage.setItem("stockdash.screener.hk.cards.v1", JSON.stringify(["0700.HK"]));
  const win = {
    document: doc,
    localStorage: storage,
    sessionStorage: makeStorage(),
    setTimeout,
    clearTimeout,
    StockDashHooks: {},
    StockDash: {
      state: { tab: "screener", config: { watchlist: [] } },
      safeUrl: (u) => (/^https?:\/\//i.test(u || "") ? u : "#"),
      fetchJson: (url) => mockFetch(url).then((r) => r.json()),
    },
    fetch: mockFetch,
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  win.StockDashHooks.renderScreener(appEl);
  await new Promise((r) => setTimeout(r, 60));

  // 展开 Top5 股东明细，核验主视图与直接持股去重
  (appListeners.get("click") || []).forEach((fn) => fn({
    stopPropagation() {},
    target: {
      closest: (sel) => (sel === "[data-sc-panel]" ? { getAttribute: (k) => (k === "data-sc-panel" ? "holders" : "0700.HK") } : null),
    },
  }));
  assert.ok(appEl.innerHTML.includes("港股公司筛选") && appEl.innerHTML.includes("data-sc-market=\"HK\""), "should render HKEX market tab and heading");
  assert.ok(appEl.innerHTML.includes("腾讯控股") && appEl.innerHTML.includes("软件服务"), "should render HK card and industry");
  assert.ok(appEl.innerHTML.includes("未单列固定资产开支"), "should guard FCF display when capexPartial is set");
  assert.ok(appEl.innerHTML.includes("主要提供增值服务") && appEl.innerHTML.includes("增值服务") && appEl.innerHTML.includes("48.1%"), "should render HK core business and product mix");
  assert.ok(appEl.innerHTML.includes("56.8%") && appEl.innerHTML.includes("31.2%"), "should render latest HK margins");
  assert.ok(appEl.innerHTML.includes("每股派HK$5.3") && appEl.innerHTML.includes("股息率 1.51%"), "should render HKD dividend and yield");
  assert.ok(appEl.innerHTML.includes("31.46%") && !appEl.innerHTML.includes("40.31%"), "direct holder mode must deduplicate indirect controlling entity (22.6043 + 8.8522 = 31.46%)");

  // 展开详细指标，核验资本开支(仅无形资产)标注
  (appListeners.get("click") || []).forEach((fn) => fn({
    stopPropagation() {},
    target: {
      closest: (sel) => (sel === "[data-sc-toggle]" ? { getAttribute: () => "0700.HK", closest: () => null } : null),
    },
  }));
  assert.ok(appEl.innerHTML.includes("资本开支(仅无形资产)"), "expanded metrics should explicitly label intangible-only CapEx");

  // 切换全部权益披露口径
  (appListeners.get("click") || []).forEach((fn) => fn({
    stopPropagation() {},
    target: {
      closest: (sel) => (sel === "[data-sc-hmode]" ? { getAttribute: (k) => (k === "data-sc-hmode" ? "all" : "0700.HK") } : null),
    },
  }));
  assert.ok(appEl.innerHTML.includes("40.31%") && appEl.innerHTML.includes("马化腾"), "all holder mode should show full disclosures including indirect holdings");

  // 展开 6M/12M 港股 K 线并验证 HK$ 报价前缀
  (appListeners.get("click") || []).forEach((fn) => fn({
    stopPropagation() {},
    target: {
      closest: (sel) => (sel === "[data-sc-panel]" ? { getAttribute: (k) => (k === "data-sc-panel" ? "kline" : "0700.HK") } : null),
    },
  }));
  assert.ok(appEl.innerHTML.includes('<svg class="sc-kl-svg"') && appEl.innerHTML.includes("HK$"), "should render HKD SVG K-line");
  assert.deepEqual(JSON.parse(storage.getItem("stockdash.screener.cards.v1")), ["NVDA"], "US saved cards must remain intact");
});

test("search.js renders native multi-period F10 financials and valuation/dividend enrichment for CN and HK stocks with bank GM & HK CapEx guards", async () => {
  const src = read("search.js");
  const docListeners = new Map();
  const finHost = makeEl("div");
  finHost.setAttribute("id", "dyn-cn-hk-fin");
  const valHost = makeEl("div");
  valHost.setAttribute("id", "dyn-cn-hk-val");
  const doc = {
    documentElement: makeEl("html"),
    body: makeEl("body"),
    activeElement: null,
    createElement: (tag) => makeEl(tag),
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    querySelector(sel) {
      if (sel === "#dyn-cn-hk-fin") return finHost;
      if (sel === "#dyn-cn-hk-val") return valHost;
      return null;
    },
    querySelectorAll() { return []; },
  };

  const mockFetch = (url) => {
    let payload = { result: { data: [] } };
    if (url.includes("RPT_HKF10_FN_MAININDICATOR") && url.includes("00700.HK")) {
      payload = {
        result: {
          data: [
            {
              SECUCODE: "00700.HK", REPORT_DATE: "2026-09-30 00:00:00", REPORT_TYPE: "2026年三季报", DATE_TYPE_CODE: "004",
              OPERATE_INCOME: 608579000000, OPERATE_INCOME_YOY: 9.18, HOLDER_PROFIT: 177727000000, HOLDER_PROFIT_YOY: 6.69,
              GROSS_PROFIT_RATIO: 56.79, NET_PROFIT_RATIO: 29.99, ROE_AVG: 15.02, NETCASH_OPERATE: 156713000000,
              DEBT_ASSET_RATIO: 44.69, BASIC_EPS: 19.70, DPS_HKD: 5.3, DIVIDEND_RATE: 1.51, ORG_TYPE: "一般企业",
            },
            {
              SECUCODE: "00700.HK", REPORT_DATE: "2025-12-31 00:00:00", REPORT_TYPE: "2025年年报", DATE_TYPE_CODE: "001",
              OPERATE_INCOME: 751766000000, OPERATE_INCOME_YOY: 13.86, HOLDER_PROFIT: 224842000000, HOLDER_PROFIT_YOY: 15.85,
              GROSS_PROFIT_RATIO: 56.21, NET_PROFIT_RATIO: 30.57, ROE_AVG: 21.10, NETCASH_OPERATE: 303052000000,
              DEBT_ASSET_RATIO: 39.13, BASIC_EPS: 24.51, DPS_HKD: 5.3, DIVIDEND_RATE: 1.51, ORG_TYPE: "一般企业",
            },
          ],
        },
      };
    } else if (url.includes("RPT_HKF10_FN_CASHFLOW_PC") && url.includes("00700.HK")) {
      // 仅披露无形资产开支，未单列购建固定资产
      payload = {
        result: {
          data: [
            { SECUCODE: "00700.HK", REPORT_DATE: "2025-12-31 00:00:00", DATE_TYPE_CODE: "001", STD_ITEM_NAME: "购建无形资产及其他资产", AMOUNT: -25393000000 },
          ],
        },
      };
    } else if (url.includes("RPT_HKF10_INFO_DIVIDEND") && url.includes("00700.HK")) {
      payload = {
        result: {
          data: [
            { SECUCODE: "00700.HK", EX_DIVIDEND_DATE: "2026-05-15 00:00:00", ASSIGN_PERIOD: "2025末期", PLAN_EXPLAIN: "每股派港币5.3元", ASSIGN_PROGRESS: "实施分配", IS_DIVIDEND: "1" },
          ],
        },
      };
    }
    return Promise.resolve({
      ok: true,
      json: () => Promise.resolve(payload),
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    });
  };

  const hkStock = {
    ticker: "0700.HK", name: "腾讯控股", market: "HK", currency: "HKD", dynamic: true, tvSymbol: "HKEX:700",
    meta: { symbol: "0700.HK", zh: "腾讯控股", en: "TENCENT", ex: "HKEX", market: "HK", code: "0700" },
  };
  const win = {
    document: doc,
    localStorage: makeStorage(),
    sessionStorage: makeStorage(),
    setTimeout,
    clearTimeout,
    TextDecoder,
    StockDashHooks: {},
    StockDash: {
      state: { tab: "stocks", view: "0700.HK", cols: "2", order: ["price", "financials", "valuation"], hidden: {}, collapsed: {}, stocks: [] },
      esc: (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
      isNum: (v) => typeof v === "number" && isFinite(v),
      safeUrl: (u) => (/^https?:\/\//i.test(u || "") ? u : "#"),
      theme: () => "light",
      seg: () => "",
      cardHtml: (_id, body) => body,
      subModules: () => ["financials", "valuation"],
      findStock: (tk) => (tk === "0700.HK" ? hkStock : null),
      saveLayout() {},
      render() {},
    },
    fetch: mockFetch,
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  const H = win.StockDashHooks;

  // 1. 纯逻辑单测：A股普通公司（完整 FCF）vs A股银行（屏蔽毛利率）vs 港股阿里（含 PPE 完整 FCF）
  const cnData = H._buildCnFinData(
    [
      { REPORT_DATE: "2025-12-31 00:00:00", REPORT_DATE_NAME: "2025年报", REPORT_TYPE: "年报", ORG_TYPE: "一般企业", TOTALOPERATEREVE: 174144000000, TOTALOPERATEREVETZ: 15.66, PARENTNETPROFIT: 86228000000, PARENTNETPROFITTZ: 15.38, XSMLL: 91.93, XSJLL: 52.27, ROEJQ: 36.02, ZCFZL: 19.04, EPSJB: 68.64 },
      { REPORT_DATE: "2025-09-30 00:00:00", REPORT_DATE_NAME: "2025三季报", REPORT_TYPE: "三季报", ORG_TYPE: "一般企业", TOTALOPERATEREVE: 123123000000, TOTALOPERATEREVETZ: 16.9, PARENTNETPROFIT: 60828000000, PARENTNETPROFITTZ: 15.0, XSMLL: 91.5, XSJLL: 51.8, ROEJQ: 24.5, ZCFZL: 15.2, EPSJB: 48.4 },
    ],
    [{ REPORT_DATE: "2025-12-31 00:00:00", NETCASH_OPERATE: 92464000000, CONSTRUCT_LONG_ASSET: 5500000000 }],
    [{ REPORT_DATE: "2025-12-31 00:00:00", IMPL_PLAN_PROFILE: "10派276.24元(含税,扣税后248.62元)", EX_DIVIDEND_DATE: "2026-06-20 00:00:00", ASSIGN_PROGRESS: "实施分配" }]
  );
  assert.equal(cnData.periods.length, 2);
  assert.equal(cnData.periods[0].fcf, 92464000000 - 5500000000);
  assert.equal(cnData.periods[0].capexPartial, false);
  assert.equal(cnData.divInfo.profile, "10派276.24元");
  assert.equal(cnData.divInfo.exDate, "2026-06-20");

  const bankData = H._buildCnFinData(
    [{ REPORT_DATE: "2026-09-30 00:00:00", REPORT_DATE_NAME: "2026三季报", REPORT_TYPE: "三季报", ORG_TYPE: "银行", TOTALOPERATEREVE: 264852000000, PARENTNETPROFIT: 116476000000, XSMLL: 88.0, XSJLL: 44.23, ROEJQ: 10.12, ZCFZL: 89.90 }],
    [], []
  );
  assert.equal(bankData.periods[0].isFin, true);
  assert.equal(bankData.periods[0].gm, null, "bank gross margin must be nulled");

  const babaData = H._buildHkFinData(
    [{ REPORT_DATE: "2026-03-31 00:00:00", REPORT_TYPE: "2026年年报", DATE_TYPE_CODE: "001", ORG_TYPE: "一般企业", OPERATE_INCOME: 1023670000000, HOLDER_PROFIT: 103592000000, GROSS_PROFIT_RATIO: 39.81, NET_PROFIT_RATIO: 9.98, NETCASH_OPERATE: 76213000000 }],
    [
      { REPORT_DATE: "2026-03-31 00:00:00", DATE_TYPE_CODE: "001", STD_ITEM_NAME: "购建固定资产", AMOUNT: -126063000000 },
      { REPORT_DATE: "2026-03-31 00:00:00", DATE_TYPE_CODE: "001", STD_ITEM_NAME: "购建无形资产及其他资产", AMOUNT: -874000000 },
    ],
    []
  );
  assert.equal(babaData.periods[0].capexPartial, false);
  assert.equal(babaData.periods[0].capex, 126937000000);
  assert.equal(babaData.periods[0].fcf, 76213000000 - 126937000000);

  // 2. 端到端渲染：港股 0700.HK 挂载 dyn-fin 并验证方案 A 守卫 + 图表模式切换 + 估值分红补齐
  finHost.setAttribute("data-tk", "0700.HK");
  valHost.setAttribute("data-tk", "0700.HK");
  const dyn = H.renderDynamic(hkStock);
  assert.ok(dyn.mounts.includes("dyn-fin"), "CN/HK dynamic stock should register dyn-fin mount");
  H.afterRender(hkStock, dyn);
  await new Promise((r) => setTimeout(r, 40));

  assert.ok(finHost.innerHTML.includes('<svg class="df-svg"') && finHost.innerHTML.includes("2026年三季报") && finHost.innerHTML.includes("2025年年报"), "should render multi-period SVG chart and table");
  assert.ok(finHost.innerHTML.includes("未单列PPE"), "table should flag intangible-only HK CapEx period");
  assert.ok(valHost.innerHTML.includes("未单列固定资产开支") && valHost.innerHTML.includes("每股派HK$5.3") && valHost.innerHTML.includes("1.51%"), "valuation card should show Scheme A FCF guard and HKD dividend/yield");

  // 切换至 仅年报 + 经营现金流/FCF 模式
  (docListeners.get("click") || []).forEach((fn) => fn({
    target: { closest: (sel) => (sel === "[data-df-scope]" ? { getAttribute: (k) => (k === "data-df-scope" ? "annual" : "0700.HK") } : null) },
  }));
  (docListeners.get("click") || []).forEach((fn) => fn({
    target: { closest: (sel) => (sel === "[data-df-mode]" ? { getAttribute: (k) => (k === "data-df-mode" ? "cf" : "0700.HK") } : null) },
  }));
  assert.ok(finHost.innerHTML.includes("2025年年报") && !finHost.innerHTML.includes("2026年三季报"), "annual scope should filter out interim reports");
  assert.ok(finHost.innerHTML.includes("部分期未单列固定资产开支，不计算 FCF"), "cashflow chart mode should note intangible-only CapEx periods");
});

test("kline.js maps portfolio B/S trades with currency guard, computes relative strength vs market benchmark, and renders markers & RS pane", async () => {
  const src = read("kline.js");
  const storage = makeStorage();
  const mockTrades = [
    { date: "2026-10-03", side: "buy", shares: 50, price: 102, note: "首仓" },   // 周六，顺延吸附至周一 2026-10-05
    { date: "2026-10-05", side: "buy", shares: 50, price: 104, note: "加仓" },   // 同柱两笔买入 -> B×2
    { date: "2026-10-08", side: "sell", shares: 40, price: 130, note: "止盈" },  // 末根 K 柱卖出 -> S
  ];
  const spyDays = [
    ["2026-10-01", "500", "500", "502", "498", "1000000"],
    ["2026-10-02", "501", "505", "506", "500", "1000000"],
    ["2026-10-05", "505", "510", "512", "504", "1000000"],
    ["2026-10-06", "510", "520", "522", "509", "1000000"],
    ["2026-10-08", "520", "550", "552", "518", "1000000"], // +10%
  ];
  const nvdaDays = [
    ["2026-10-01", "100", "100", "102", "98", "5000000"],
    ["2026-10-02", "101", "104", "106", "100", "5000000"],
    ["2026-10-05", "103", "106", "108", "101", "5000000"],
    ["2026-10-06", "106", "115", "118", "105", "5000000"],
    ["2026-10-08", "116", "130", "132", "114", "5000000"], // +30% -> Alpha = +20%
  ];

  const win = {
    localStorage: storage,
    document: { documentElement: {} },
    getComputedStyle: () => ({ getPropertyValue: () => "#2563eb" }),
    setTimeout,
    clearTimeout,
    StockPortfolio: {
      get: (sym) => (sym === "NVDA" ? { shares: 60, avgCost: 103, currency: "USD", trades: mockTrades } : sym === "0700.HK" ? { shares: 100, avgCost: 400, currency: "USD", trades: mockTrades } : null),
    },
    fetch: (url) => {
      if (url.includes("usSPY.AM")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: { "usSPY.AM": { qfqday: spyDays } } }) });
      }
      if (url.includes("usNVDA")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: { "usNVDA.OQ": { qfqday: nvdaDays } } }) });
      }
      return Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)), json: () => Promise.resolve({}) });
    },
    TextDecoder,
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  const K = win.StockKline;

  // 1. resolveTrades 币种守卫
  const okTrades = K.resolveTrades({ symbol: "NVDA" }, "USD");
  assert.equal(okTrades.length, 3);
  const badCurTrades = K.resolveTrades({ symbol: "0700.HK" }, "HKD");
  assert.equal(badCurTrades.length, 0, "mismatched currency trades must be ignored");

  // 2. mapTradesToBars 日K/周K/月K 映射与周末吸附
  const viewBars = [
    { d: "2026-10-01", o: 100, h: 102, l: 98, c: 100, v: 10 },
    { d: "2026-10-02", o: 101, h: 106, l: 100, c: 104, v: 10 },
    { d: "2026-10-05", o: 103, h: 108, l: 101, c: 106, v: 10 },
    { d: "2026-10-06", o: 106, h: 118, l: 105, c: 115, v: 10 },
    { d: "2026-10-08", o: 116, h: 132, l: 114, c: 130, v: 10 },
  ];
  const dayMap = K.mapTradesToBars(okTrades, viewBars, "day");
  assert.equal(dayMap[2].buys.length, 2, "Saturday 10-03 and Monday 10-05 buys should merge on bar 2 (2026-10-05)");
  assert.equal(dayMap[4].sells.length, 1, "2026-10-08 sell should map to bar 4");

  const monthMap = K.mapTradesToBars(okTrades, [{ d: "2026-10-31", c: 130 }], "month");
  assert.equal(monthMap[0].buys.length, 2);
  assert.equal(monthMap[0].sells.length, 1);

  // 3. benchmarkFor 自动按市场匹配基准
  assert.equal(K.benchmarkFor({ market: "US" }).id, "SPY");
  assert.equal(K.benchmarkFor({ market: "HK" }).id, "HSI");
  assert.equal(K.benchmarkFor({ market: "CN" }).id, "CSI300");

  // 4. computeRelativeSeries 数学计算与节假日向前回溯对齐
  const benchBars = [
    { d: "2026-10-01", c: 500 },
    { d: "2026-10-02", c: 505 },
    // 故意缺少 2026-10-05 验证向前回溯到 2026-10-02
    { d: "2026-10-06", c: 520 },
    { d: "2026-10-08", c: 550 },
  ];
  const rs = K.computeRelativeSeries(viewBars, benchBars, "day");
  assert.ok(rs && Math.abs(rs.stockPct[4] - 30) < 1e-6);
  assert.ok(Math.abs(rs.benchPct[4] - 10) < 1e-6);
  assert.ok(Math.abs(rs.alphaPct[4] - 20) < 1e-6);
  assert.ok(Math.abs(rs.benchPct[2] - 1) < 1e-6, "missing benchmark day should snap back to 2026-10-02 (+1%)");

  // 5. 端到端 mount 渲染：买卖点 B×2 / S + 顶部交易 pill + RS 相对强弱副图
  const readoutEl = makeEl("div");
  const indStripEl = makeEl("div");
  const subReadoutEl = makeEl("text");
  const svgEl = makeEl("svg");
  svgEl.querySelector = (sel) => (sel === ".kx-sub-readout" ? subReadoutEl : null);
  const plotEl = makeEl("div");
  plotEl.clientWidth = 600;
  plotEl.querySelector = (sel) => (sel === "svg" ? svgEl : null);
  const footEl = makeEl("div");
  const auxEl = makeEl("div");
  const toolsListeners = [];
  const toolsEl = makeEl("div");
  toolsEl.addEventListener = (_ev, fn) => toolsListeners.push(fn);
  const host = makeEl("div");
  host.isConnected = true;
  host.clientWidth = 600;
  host.querySelector = (sel) => {
    if (sel === "#kx-readout") return readoutEl;
    if (sel === "#kx-ind-strip") return indStripEl;
    if (sel === "#kx-plot") return plotEl;
    if (sel === "#kx-foot") return footEl;
    if (sel === "#kx-aux-toggles") return auxEl;
    if (sel === ".kx-tools") return toolsEl;
    return null;
  };
  host.querySelectorAll = () => [];

  K.mount(host, { market: "US", symbol: "NVDA", ex: "NASDAQ", currency: "USD", name: "英伟达", usDirectSuffix: "NVDA.OQ" });
  await new Promise((r) => setTimeout(r, 40));

  assert.ok(auxEl.innerHTML.includes("买卖点"), "aux toggles should expose 买卖点 button when trades exist");
  assert.ok(plotEl.innerHTML.includes("kx-tr-marker is-buy") && plotEl.innerHTML.includes("B×2"), "SVG should draw grouped B×2 marker");
  assert.ok(plotEl.innerHTML.includes("kx-tr-marker is-sell") && plotEl.innerHTML.includes(">S<"), "SVG should draw S marker");
  assert.ok(readoutEl.innerHTML.includes("kx-tr-pill is-sell") && readoutEl.innerHTML.includes("止盈"), "latest bar readout should show trade pill");

  // 切换到 RS 强弱副图
  toolsListeners.forEach((fn) => fn({
    target: {
      closest: () => ({
        hasAttribute: (k) => k === "data-kx-sub",
        getAttribute: (k) => (k === "data-kx-sub" ? "RS" : null),
      }),
    },
  }));
  await new Promise((r) => setTimeout(r, 40));

  assert.ok(plotEl.innerHTML.includes("kx-rs-stock") && plotEl.innerHTML.includes("kx-rs-bench"), "RS sub-pane should draw stock and benchmark paths");
  assert.ok(subReadoutEl.textContent.includes("强弱(vs 标普500)") && subReadoutEl.textContent.includes("+30.00%") && subReadoutEl.textContent.includes("+10.00%") && subReadoutEl.textContent.includes("+20.00%"), "RS readout should display stock, benchmark, and alpha percentages");
});

test("portfolio.js records cash dividends (active, closed carry-over, v2 sync) and computes structure diagnostics with alerts and F10 dividend yield", async () => {
  const src = read("portfolio.js");
  const storage = makeStorage();
  const win = {
    StockDash: {
      state: {
        view: "overview",
        stocks: [
          { ticker: "NVDA", name: "英伟达", currency: "USD", market: "US", price: 150, dayPct: 1.0 },
          { ticker: "MSFT", name: "微软", currency: "USD", market: "US", price: 100, dayPct: 0.4 },
          { ticker: "0700.HK", name: "腾讯控股", currency: "HKD", market: "HK", price: 390, dayPct: 0.5 },
          { ticker: "600519.SH", name: "贵州茅台", currency: "CNY", market: "CN", price: 1400, dayPct: 0.2 }
        ],
        data: { fxRates: { USDHKD: 7.8, USDCNY: 7.0, USDKRW: 1350, updatedAt: "2027-01-02T10:00:00+08:00" } }
      },
      findStock(tk) { return this.state.stocks.find((x) => x.ticker === tk) || null; },
      baseStockMap() { return {}; },
      bjToday() { return "2027-01-02"; },
      render() {}
    },
    localStorage: storage,
    document: { addEventListener() {}, querySelector() { return null; }, getElementById() { return null; } },
    fetch(url) {
      if (url.includes("hk_screener.json")) {
        const row = new Array(25).fill(null);
        row[0] = "0700.HK"; row[20] = "资讯科技"; row[22] = 1.2;
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ rows: [row] }) });
      }
      if (url.includes("cn_screener.json")) {
        const row = new Array(24).fill(null);
        row[0] = "600519.SS"; row[20] = 19.5; row[21] = "白酒Ⅱ";
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ rows: [row] }) });
      }
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    },
    TextEncoder,
    TextDecoder,
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    Intl
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  const P = win.StockPortfolio;

  // 1. 建仓 + 记入现金分红（不改动持股与均价）
  assert.equal(P.set("NVDA", { shares: 100, avgCost: 100, currency: "USD" }), true);     // 15,000 USD
  assert.equal(P.set("0700.HK", { shares: 100, avgCost: 350, currency: "HKD" }), true);  // 39,000 HKD = 5,000 USD
  assert.equal(P.set("600519.SH", { shares: 10, avgCost: 1300, currency: "CNY" }), true); // 14,000 CNY = 2,000 USD
  assert.equal(P.set("MSFT", { shares: 10, avgCost: 90, currency: "USD" }), true);       // 1,000 USD
  assert.equal(P.setCashMap({ USD: 2000, HKD: 0, CNY: 0, KRW: 0 }), true);               // 总资产 25,000 USD

  const divRes1 = P.recordTrade("0700.HK", { side: "dividend", amount: 390, date: "2026-06-15", note: "2025末期息" });
  assert.equal(divRes1.ok, true);
  assert.equal(divRes1.shares, 100, "dividend must not change shares");
  assert.equal(divRes1.avgCost, 350, "dividend must not change avgCost");
  assert.equal(divRes1.dividendTotal, 390);
  const hkPos = P.get("0700.HK");
  assert.equal(hkPos.dividendTotal, 390);
  assert.equal(hkPos.trades.length, 1);
  assert.equal(hkPos.trades[0].side, "dividend");

  // 对未持仓股票记分红 -> 自动记入 closedDividends
  const divUnheld = P.recordTrade("AAPL", { side: "dividend", amount: 50, date: "2026-08-01", note: "清仓后补发" });
  assert.equal(divUnheld.ok, true);
  assert.equal(divUnheld.shares, 0);
  assert.equal(P.getMeta().closedDividends.USD, 50);

  // 2. 总览渲染触发懒加载 hk_screener.json & cn_screener.json（验证 r[21] 行业与 .SS/.SH 别名）
  const html = P.renderOverviewPanel();
  assert.ok(html.includes('id="pf-diag-card"') && html.includes("组合结构诊断与股息"), "overview should render diagnostics card");
  assert.ok(html.includes("+ 记一笔分红") && html.includes("累计现金分红"), "overview should render dividend action and KPI");
  await new Promise((r) => setTimeout(r, 30));

  const groups = P.computeGroups();
  const sum = P.computeSummary(groups);
  assert.equal(sum.hasAnyDividend, true);
  // 390 HKD / 7.8 = 50 USD + 50 USD = 100 USD
  assert.ok(Math.abs(sum.totalDividend - 100) < 1e-6, "totalDividend should convert HKD + closed USD dividends");

  // 验证懒加载索引自动解析（HK r[20]/r[22] 与 CN r[21] 且 600519.SH 匹配 600519.SS）
  const diagAuto = P.computeDiagnostics(groups, sum);
  assert.equal(diagAuto.indCoveredCount, 2, "HK and CN holdings should match screener industry via lazy fetch");
  assert.ok(diagAuto.industries.some((x) => x.name === "白酒Ⅱ") && diagAuto.industries.some((x) => x.name === "资讯科技"), "should parse CN r[21] (not debt ratio r[20]) and HK r[20]");
  assert.equal(diagAuto.yieldCoveredCount, 1, "HK r[22] yield should be read while CN/US without yield are not fabricated");
  assert.ok(Math.abs(diagAuto.estAnnualDiv - 60) < 1e-6, "5000 USD * 1.2% = 60 USD");

  // 验证显式 refOverride 的集中度、HHI 有效持仓数与加权股息
  const refOverride = {
    "0700.HK": { ind: "互联网", divRate: 1.2 },
    "600519.SH": { ind: "白酒", divRate: 3.5 }
  };
  const diag = P.computeDiagnostics(groups, sum, refOverride);
  assert.ok(diag && diag.equityCount === 4);
  assert.equal(diag.top1.ticker, "NVDA");
  // NVDA 15000 / 25000 = 60%
  assert.ok(Math.abs(diag.top1.assetPct - 60) < 1e-6);
  // Top3 = (15000+5000+2000)/25000 = 88%
  assert.ok(Math.abs(diag.top3Pct - 88) < 1e-6);
  // 有效持仓数 = 1 / ((15/23)^2 + (5/23)^2 + (2/23)^2 + (1/23)^2) = 529 / 255 ≈ 2.0745
  assert.ok(Math.abs(diag.effectiveN - (529 / 255)) < 1e-3);
  assert.equal(diag.indCoveredCount, 2, "only stocks with real ref industry should count as covered");
  assert.equal(diag.yieldCoveredCount, 2, "only stocks with real F10 yield should count");
  // 预期年股息（USD）= 5000*1.2% + 2000*3.5% = 60 + 70 = 130 USD
  assert.ok(Math.abs(diag.estAnnualDiv - 130) < 1e-6);
  assert.ok(diag.alerts.some((a) => a.level === "high" && a.text.includes("单股集中偏高")), "should trigger high single-stock alert > 40%");
  assert.ok(diag.alerts.some((a) => a.text.includes("前三大重仓")), "should trigger Top-3 alert > 65%");

  // 3. 全仓卖出时，历史累计分红自动转入 closedDividends 不丢失
  const divNvda = P.recordTrade("NVDA", { side: "dividend", amount: 25, date: "2026-09-01" });
  assert.equal(divNvda.ok, true);
  const sellAll = P.recordTrade("NVDA", { side: "sell", shares: 100, price: 160, date: "2026-10-01" });
  assert.equal(sellAll.ok, true);
  assert.equal(sellAll.closed, true);
  assert.equal(P.get("NVDA"), null);
  assert.equal(P.getMeta().closedDividends.USD, 75, "closing NVDA should carry its 25 USD dividend into closedDividends.USD (50+25)");

  // 4. v2 同步包完整往返保留分红与流水
  const exported = P.exportData();
  const metaSnap = P.exportMeta();
  assert.equal(metaSnap.closedDividends.USD, 75);
  assert.equal(P.clearAll(), true);
  assert.equal(P.importData({ v: 2, p: exported, m: metaSnap }, "replace").ok, true);
  assert.equal(P.get("0700.HK").dividendTotal, 390);
  assert.equal(P.get("0700.HK").trades[0].side, "dividend");
  assert.equal(P.getMeta().closedDividends.USD, 75);
});

test("sec.js separates Form 4 & SC 13D/13G into own array, preserves Form 4 XSL URL, invalidates stale cache, and renders insider/ownership tabs & summary", async () => {
  const src = read("sec.js");
  const sStore = makeStorage();
  // 模拟旧版无 own 字段的 sessionStorage 缓存，验证会自动失效并重新请求
  sStore.setItem("sec.sub.0001045810", JSON.stringify({ name: "OLD CACHE", rows: [], at: Date.now() }));

  const clickListeners = [];
  const secBox = {
    isConnected: true,
    innerHTML: "",
    getAttribute(k) { return k === "data-sec-ticker" ? "NVDA" : null; },
    closest(sel) { return sel === ".sec-module" ? this : null; }
  };

  const mockSubmissions = {
    name: "NVIDIA CORP",
    filings: {
      recent: {
        form: ["10-Q", "4", "4/A", "4", "3", "SC 13D", "SCHEDULE 13G/A", "8-K"],
        filingDate: ["2026-12-20", "2026-12-28", "2026-11-15", "2026-06-01", "2026-12-10", "2026-12-05", "2026-11-14", "2026-11-20"],
        reportDate: ["2026-10-26", "2026-12-26", "2026-11-13", "2026-05-30", "2026-12-08", "", "", "2026-11-20"],
        accessionNumber: [
          "0001045810-26-000101", "0001045810-26-000102", "0001045810-26-000103", "0001045810-26-000050",
          "0001045810-26-000104", "0001193125-26-000201", "0001193125-26-000190", "0001045810-26-000099"
        ],
        primaryDocument: [
          "xsl/nvda-10q.htm", "xslF345X05/wk-form4.xml", "xslF345X05/wk-form4a.xml", "wk-form4-old.xml",
          "xslF345X02/form3.xml", "d13d.htm", "d13ga.htm", "nvda-8k.htm"
        ],
        items: ["", "", "", "", "", "", "", "2.02,9.01"],
        primaryDocDescription: ["10-Q", "FORM 4", "FORM 4/A", "FORM 4", "FORM 3", "SC 13D", "SCHEDULE 13G/A", "8-K"]
      }
    }
  };

  let fetchedLiveSec = 0;
  const win = {
    StockDash: {
      esc: (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
      safeUrl: (u) => String(u || "#"),
      state: { data: { stocks: [{ ticker: "NVDA", secFilings: { cik: "0001045810" } }] } },
      fetchJson(url) {
        if (url.includes("sec_xbrl_core.json")) {
          return Promise.resolve({ updatedAt: "2027-01-01", coreTickers: ["NVDA"], tickers: { NVDA: "0001045810" }, ciks: {} });
        }
        if (url.includes("sec_filings.json")) {
          return Promise.resolve({ updatedAt: "2027-01-01", ciks: {} });
        }
        return Promise.resolve({});
      }
    },
    StockDashHooks: {},
    sessionStorage: sStore,
    document: {
      querySelectorAll(sel) { return sel === ".sec-module[data-sec-ticker]" ? [secBox] : []; },
      addEventListener(ev, fn) { if (ev === "click") clickListeners.push(fn); }
    },
    fetch(url) {
      if (url.includes("data.sec.gov/submissions/CIK0001045810.json")) {
        fetchedLiveSec++;
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockSubmissions) });
      }
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    },
    setTimeout,
    clearTimeout,
    AbortController
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));

  const S = win.StockSecXbrl;
  // 1. compactSub 分离 rows (KEY_FORMS) 与 own (Form 4/3/5 + 13D/13G)
  const comp = S.compactSub(mockSubmissions);
  assert.equal(comp.rows.length, 2, "rows must only contain KEY_FORMS (10-Q, 8-K)");
  assert.equal(comp.own.length, 6, "own must collect 4/4A/3 + SC 13D / SCHEDULE 13G/A");

  // 2. docUrl：Form 4 保留 xslF345X05 渲染路径，10-Q 剥离前缀
  assert.equal(
    S.docUrl("0001045810", comp.own[0]),
    "https://www.sec.gov/Archives/edgar/data/1045810/000104581026000102/xslF345X05/wk-form4.xml"
  );
  assert.equal(
    S.docUrl("0001045810", comp.rows[0]),
    "https://www.sec.gov/Archives/edgar/data/1045810/000104581026000101/nvda-10q.htm"
  );

  // 3. summarizeOwnership：90 天窗口（2027-01-02 为基准 -> 含 2026-12-28 与 2026-11-15，不含 2026-06-01 与 Form 3）
  const sum = S.summarizeOwnership(comp.own, Date.parse("2027-01-02T00:00:00Z"));
  assert.equal(sum.form4_90d, 2);
  assert.equal(sum.insiderTotal, 4);
  assert.equal(sum.instTotal, 2);
  assert.equal(sum.latestForm4Date, "2026-12-28");
  assert.equal(sum.latestInstDate, "2026-12-05");
  assert.equal(sum.latestInstForm, "SC 13D");

  // 4. 端到端渲染 + 过期缓存失效 + 切换 insider / ownership 标签页
  win.StockDashHooks.afterRender({}, {});
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(fetchedLiveSec, 1, "stale cache without .own must be invalidated and refetched live");
  assert.ok(secBox.innerHTML.includes("内部人 Form 4") && secBox.innerHTML.includes("大股东 13D/13G"), "filter bar should show Form 4 and 13D/13G tabs");
  assert.ok(secBox.innerHTML.includes("sec-own-summary") && secBox.innerHTML.includes("SC 13D"), "ownership summary bar should render Form 4 & 13D/13G highlights");
  // 默认 all 视图不应混入 Form 4
  assert.ok(!secBox.innerHTML.includes("sec-f-form4"), "default all filings tab must stay focused on KEY_FORMS");

  // 点击切换到「内部人 Form 4」
  clickListeners.forEach((fn) => fn({
    target: {
      closest(sel) {
        if (sel === "[data-sec-filter],[data-sec-refresh]") {
          return {
            hasAttribute: (k) => k === "data-sec-filter",
            getAttribute: (k) => (k === "data-sec-filter" ? "insider" : null),
            closest: (s) => (s === ".sec-module" ? secBox : null)
          };
        }
        return null;
      }
    }
  }));
  assert.ok(secBox.innerHTML.includes("sec-f-form4") && secBox.innerHTML.includes("xslF345X05/wk-form4.xml"), "insider tab should render Form 4 items with XSL formatted URL");
  assert.ok(!secBox.innerHTML.includes("sec-f-13d"), "insider tab should not include 13D filings");

  // 点击切换到「大股东 13D/13G」
  clickListeners.forEach((fn) => fn({
    target: {
      closest(sel) {
        if (sel === "[data-sec-filter],[data-sec-refresh]") {
          return {
            hasAttribute: (k) => k === "data-sec-filter",
            getAttribute: (k) => (k === "data-sec-filter" ? "ownership" : null),
            closest: (s) => (s === ".sec-module" ? secBox : null)
          };
        }
        return null;
      }
    }
  }));
  assert.ok(secBox.innerHTML.includes("sec-f-13d") && secBox.innerHTML.includes("sec-f-13g"), "ownership tab should render SC 13D and SCHEDULE 13G/A with distinct badges");
});

test("macro-charts.js renders FOMC/NFP/CPI/PCE SVG charts, FOMC Redline Diff, and macro overview", async () => {
  const fomcData = JSON.parse(read("data/fomc.json"));
  const nfpData = JSON.parse(read("data/nfp.json"));
  const cpiData = JSON.parse(read("data/cpi.json"));
  const pceData = JSON.parse(read("data/pce.json"));

  const ovBox = { isConnected: true, innerHTML: "" };
  const doc = {
    addEventListener() {},
    querySelectorAll(sel) { return sel === "[data-macro-overview]" ? [ovBox] : []; },
    querySelector() { return null; }
  };
  const win = {
    StockDash: {
      esc: (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
      bjToday: () => "2027-01-02",
      fetchJson: async (p) => {
        if (p === "data/fomc.json") return fomcData;
        if (p === "data/nfp.json") return nfpData;
        if (p === "data/cpi.json") return cpiData;
        if (p === "data/pce.json") return pceData;
        throw new Error("unexpected path: " + p);
      },
      setTab() {}
    },
    StockDashHooks: {}
  };
  const ctx = vm.createContext({
    window: win,
    document: doc,
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    RegExp,
    Promise,
    isFinite
  });
  vm.runInContext(read("macro-charts.js"), ctx);
  const MC = win.StockMacroCharts;
  assert.ok(MC, "StockMacroCharts should be exported");

  // 1. 数据提取：FOMC / NFP / CPI（含 null 同比缺口）/ PCE（展开合并发布多月）
  const fomcPts = MC.extractFomcSeries(fomcData.meetings);
  assert.ok(fomcPts.length >= 8, "should extract all held FOMC meetings");
  assert.ok(fomcPts[0].date < fomcPts[fomcPts.length - 1].date, "FOMC series sorted ascending");

  const nfpInit = MC.extractNfpSeries(nfpData.releases, "initial");
  const nfpRev = MC.extractNfpSeries(nfpData.releases, "revised");
  assert.equal(nfpInit.length, nfpRev.length);
  assert.notEqual(nfpInit[0].payroll, nfpRev[0].payroll, "revised mode should reflect BLS revision");

  const cpiYoy = MC.extractCpiSeries(cpiData.releases, "yoy");
  const cpiMom = MC.extractCpiSeries(cpiData.releases, "mom");
  assert.ok(cpiYoy.some((p) => p.headline === null), "CPI YoY should preserve missing-YoY gap as null");
  assert.ok(cpiMom.every((p) => typeof p.headline === "number"), "CPI MoM should remain populated");

  const pceYoy = MC.extractPceSeries(pceData.releases, "yoy");
  assert.ok(pceYoy.some((p) => p.ym === "2025-10") && pceYoy.some((p) => p.ym === "2025-11"), "merged PCE release must expand into individual months");

  // 2. 宏观政策矩阵 + 实际利率
  const matrix = MC.buildMacroMatrix(fomcData, nfpData, cpiData, pceData);
  const decRow = matrix.find((r) => r.ym === "2026-11");
  assert.ok(decRow && typeof decRow.fedMid === "number" && typeof decRow.pceCoreYoy === "number" && typeof decRow.realRate === "number");
  assert.ok(Math.abs(decRow.realRate - (decRow.fedMid - decRow.pceCoreYoy)) < 0.02, "realRate = fedMid - pceCoreYoy");

  // 3. 4 个子页 SVG 图表不含 NaN / Infinity
  const charts = [
    MC.renderFomcChartCard(fomcData.meetings),
    MC.renderNfpChartCard(nfpData.releases, "initial"),
    MC.renderNfpChartCard(nfpData.releases, "revised"),
    MC.renderCpiChartCard(cpiData.releases, "yoy"),
    MC.renderCpiChartCard(cpiData.releases, "mom"),
    MC.renderPceChartCard(pceData.releases, "yoy"),
    MC.renderPceChartCard(pceData.releases, "mom")
  ];
  charts.forEach((html, i) => {
    assert.ok(html.includes("<svg") && html.includes("</svg>"), `chart #${i} should render SVG`);
    assert.ok(!/NaN|Infinity/.test(html), `chart #${i} must not contain NaN or Infinity`);
  });

  // 4. FOMC 词级 Redline Diff：跨不同段落数（5 段 vs 4 段）智能对齐且准确识别增删
  const tok = MC.diffTokens("Inflation remains somewhat elevated.", "Inflation remains stubbornly elevated and sticky.");
  assert.ok(tok.changed && tok.added >= 3 && tok.removed >= 1);
  const mPrev = fomcData.meetings.find((m) => m.id === "fomc-20260429");
  const mCurr = fomcData.meetings.find((m) => m.id === "fomc-20260617");
  assert.ok(mPrev && mCurr);
  const pDiff = MC.diffParagraphs(mPrev.statementEn, mCurr.statementEn);
  assert.ok(pDiff.blocks.length >= 4 && (pDiff.totalAdded + pDiff.totalRemoved) > 0);
  const diffHtml = MC.renderFomcDiffTab(mCurr, fomcData.meetings, { baseId: mPrev.id, onlyChanged: false });
  assert.ok(diffHtml.includes("fomc-diff-bar") && (diffHtml.includes("fomc-diff-ins") || diffHtml.includes("fomc-diff-del")));
  const plainDiff = MC.getFomcDiffPlainText(mCurr, fomcData.meetings, mPrev.id);
  assert.ok(plainDiff.includes("FOMC Statement Diff:"));

  // 5. 宏观全景端到端渲染
  assert.ok(win.StockDashHooks.moduleHtml("overview", null).includes("data-macro-overview"));
  win.StockDashHooks.afterRender(null, {});
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(ovBox.innerHTML.includes("mov-kpi-grid"), "macro overview should render 4 KPI cards");
  assert.ok(ovBox.innerHTML.includes("mov-combo") && ovBox.innerHTML.includes("<svg"), "macro overview should render combined chart");
  assert.ok(ovBox.innerHTML.includes("mov-diff-card"), "macro overview should render latest FOMC diff teaser");
  assert.ok(ovBox.innerHTML.includes("mov-table"), "macro overview should render macro policy matrix table");
  assert.ok(!/NaN|Infinity/.test(ovBox.innerHTML), "macro overview HTML must not contain NaN or Infinity");

  // 6. 静态接线契约校验（app.js / fomc.js / nfp.js / cpi.js / pce.js）
  assert.ok(/MACRO_SUBS\s*=\s*\["overview",\s*"fomc",\s*"nfp",\s*"cpi",\s*"pce"\]/.test(read("app.js")));
  assert.ok(read("fomc.js").includes("renderFomcDiffTab") && read("fomc.js").includes("renderFomcChartCard"));
  assert.ok(read("nfp.js").includes("renderNfpChartCard"));
  assert.ok(read("cpi.js").includes("renderCpiChartCard"));
  assert.ok(read("pce.js").includes("renderPceChartCard"));
});

test("notes.js Hub aggregates plans, computes R/R, filters/sorts, exports Markdown, and renders hub button & modal", () => {
  const ls = makeStorage();
  const bodyChildren = [];
  const doc = {
    activeElement: null,
    documentElement: { classList: { add() {}, remove() {} } },
    body: { appendChild(el) { bodyChildren.push(el); }, removeChild() {} },
    createElement(tag) {
      return {
        tagName: tag.toUpperCase(),
        className: "",
        id: "",
        hidden: true,
        innerHTML: "",
        addEventListener() {},
        querySelector() { return null; },
        querySelectorAll() { return []; }
      };
    },
    addEventListener() {},
    querySelector() { return null; }
  };
  const stockMap = {
    NVDA: { ticker: "NVDA", name: "英伟达", currency: "USD", price: 150 },
    TSLA: { ticker: "TSLA", name: "特斯拉", currency: "USD", price: 210 },
    ORCL: { ticker: "ORCL", name: "甲骨文", currency: "USD", price: 95 }
  };
  const win = {
    StockDash: {
      bjToday: () => "2027-01-02",
      state: { stocks: Object.values(stockMap) },
      findStock: (tk) => stockMap[tk] || null,
      overviewMetricOf: (s) => ({ price: s.price, currency: s.currency }),
      withLiveQuote: (s, m) => m
    },
    StockPortfolio: {
      getAll: () => ({ NVDA: { ticker: "NVDA", shares: 10, avgCost: 120 } })
    }
  };
  const ctx = vm.createContext({
    window: win,
    document: doc,
    localStorage: ls,
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    RegExp,
    JSON,
    Promise,
    isFinite,
    setTimeout,
    clearTimeout
  });
  vm.runInContext(read("notes.js"), ctx);
  const N = win.StockNotes;
  assert.ok(N && typeof N.buildHubRows === "function" && typeof N.exportMarkdown === "function");

  // 录入 3 条不同立场/预警状态的计划
  assert.equal(N.set("NVDA", { stance: "bull", targetPrice: 210, stopPrice: 130, currency: "USD", thesis: "AI 算力景气延续", catalysts: "Rubin 放量", updatedAt: "2027-01-02" }), true); // R/R = 60/20 = 3.0
  assert.equal(N.set("TSLA", { stance: "hold", targetPrice: 200, stopPrice: 150, currency: "USD", thesis: "已达目标价", updatedAt: "2027-01-01" }), true); // hitTarget
  assert.equal(N.set("ORCL", { stance: "watch", targetPrice: 140, stopPrice: 100, currency: "USD", risks: "资本开支承压", updatedAt: "2026-12-30" }), true); // hitStop

  // 1. 盈亏比计算与边界保护
  assert.equal(N.computeRR(150, 210, 130), 3);
  assert.equal(N.computeRR(210, 200, 150), null); // 已超目标价返回 null
  assert.equal(N.computeRR(95, 140, 100), null);  // 已跌破止损返回 null

  // 2. 默认排序：触及止损 > 已达目标 > 其余
  const defRes = N.buildHubRows({ filter: "all", sort: "default" });
  assert.equal(defRes.counts.all, 3);
  assert.equal(defRes.counts.alert, 2);
  assert.equal(defRes.counts.hitStop, 1);
  assert.equal(defRes.counts.hitTarget, 1);
  assert.deepEqual(defRes.rows.map((r) => r.ticker), ["ORCL", "TSLA", "NVDA"]);
  assert.equal(defRes.rows.find((r) => r.ticker === "NVDA").isHeld, true);

  // 3. 盈亏比排序 + 关键词搜索 + 仅预警筛选
  const rrRes = N.buildHubRows({ filter: "all", sort: "rr" });
  assert.equal(rrRes.rows[0].ticker, "NVDA");
  assert.equal(rrRes.rows[0].rr, 3);
  const qRes = N.buildHubRows({ filter: "all", query: "Rubin" });
  assert.deepEqual(qRes.rows.map((r) => r.ticker), ["NVDA"]);
  const alertRes = N.buildHubRows({ filter: "alert" });
  assert.equal(alertRes.rows.length, 2);

  // 4. 入口按钮含总数与触价预警角标
  const btnHtml = N.renderHubBtn();
  assert.ok(btnHtml.includes("研究工作台 (3)") && btnHtml.includes("nt-hub-alert-dot"));

  // 5. Markdown 导出包含表格、盈亏比与明细段落
  const md = N.exportMarkdown();
  assert.ok(md.includes("# 股票投研笔记与交易计划备忘录"));
  assert.ok(md.includes("3.00 : 1") && md.includes("AI 算力景气延续") && md.includes("触及止损"));

  // 6. 打开工作台弹窗渲染完整 UI
  N.openHubModal();
  assert.equal(bodyChildren.length, 1);
  assert.ok(bodyChildren[0].innerHTML.includes("研究笔记工作台（3 只标的）"));
  assert.ok(bodyChildren[0].innerHTML.includes("nt-hub-cards") && bodyChildren[0].innerHTML.includes("Rubin 放量"));
});

test("today.js unifies sec.sub cache with own array, preserves Form 4 XSL URL, and filters Form 4 / 13D / 13G", async () => {
  const ls = makeStorage();
  const ss = makeStorage();
  const clickListeners = [];
  const appHost = {
    isConnected: true,
    innerHTML: "",
    contains() { return false; },
    querySelector() { return null; }
  };
  const doc = {
    activeElement: null,
    addEventListener(ev, fn) { if (ev === "click") clickListeners.push(fn); },
    querySelector() { return null; },
    querySelectorAll() { return []; }
  };

  const mockSubmissions = {
    name: "NVIDIA CORP",
    filings: {
      recent: {
        form: ["10-Q", "4", "SC 13D", "SCHEDULE 13G/A"],
        filingDate: ["2026-12-29", "2026-12-30", "2026-12-26", "2026-12-24"],
        reportDate: ["2026-10-25", "2026-12-29", "", ""],
        accessionNumber: ["0001045810-26-000201", "0001045810-26-000202", "0001045810-26-000203", "0001045810-26-000204"],
        primaryDocument: ["xsl/nvda-10q.htm", "xslF345X05/wk-form4.xml", "sc13d.htm", "sc13ga.htm"],
        items: ["", "", "", ""],
        primaryDocDescription: ["10-Q", "FORM 4", "SC 13D", "SC 13G/A"]
      }
    }
  };
  // 写入旧格式（无 own）的缓存，验证 today.js 会将其视为过期并重新直连 SEC 写入带 own 的统一缓存
  ss.setItem("sec.sub.0001045810", JSON.stringify({ name: "NVIDIA", rows: [], at: Date.now() }));

  let secFetched = 0;
  const win = {
    StockDash: {
      esc: (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
      isNum: (v) => typeof v === "number" && isFinite(v),
      bjToday: () => "2027-01-02",
      safeUrl: (u) => (/^https?:\/\//i.test(u || "") ? u : "#"),
      state: {
        tab: "today",
        stocks: [{ ticker: "NVDA", name: "英伟达", currency: "USD", price: 150, dayPct: 1.2, secFilings: { cik: "0001045810" }, news: [] }]
      },
      fetchJson: async (p) => {
        if (p === "data/sec_filings.json") return { updatedAt: "2027-01-01T00:00:00Z", ciks: { "0001045810": { n: "NVIDIA", f: [] } } };
        throw new Error("unexpected " + p);
      }
    },
    StockNotes: {
      renderHubBtn: () => '<button type="button" class="btn nt-hub-btn" data-nt-hub-open="1">📝 研究工作台 (2)</button>'
    },
    StockMacroCalendar: {
      loadAll: async () => ({ events: [] })
    },
    StockDashHooks: {}
  };

  const ctx = vm.createContext({
    window: win,
    document: doc,
    localStorage: ls,
    sessionStorage: ss,
    fetch: async (url) => {
      if (String(url).includes("data.sec.gov/submissions/CIK0001045810.json")) {
        secFetched++;
        return { ok: true, status: 200, json: async () => mockSubmissions };
      }
      return { ok: false, status: 404, text: async () => "", json: async () => ({}) };
    },
    AbortController: undefined,
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    RegExp,
    JSON,
    Promise,
    Intl,
    isFinite,
    encodeURIComponent,
    setTimeout,
    clearTimeout
  });
  vm.runInContext(read("today.js"), ctx);
  const T = win.StockToday;
  assert.ok(T && typeof T.compactSecSub === "function" && typeof T.fmtSecUrl === "function");

  // 1. compactSecSub 与 fmtSecUrl 契约
  const comp = T.compactSecSub(mockSubmissions);
  assert.equal(comp.rows.length, 1);
  assert.equal(comp.own.length, 3);
  assert.equal(
    T.fmtSecUrl("0001045810", "0001045810-26-000202", "xslF345X05/wk-form4.xml", "4"),
    "https://www.sec.gov/Archives/edgar/data/1045810/000104581026000202/xslF345X05/wk-form4.xml"
  );
  assert.equal(
    T.fmtSecUrl("0001045810", "0001045810-26-000201", "xsl/nvda-10q.htm", "10-Q"),
    "https://www.sec.gov/Archives/edgar/data/1045810/000104581026000201/nvda-10q.htm"
  );

  // 2. mount 触发直连 SEC 并把带 own 的结构写回共享缓存
  T.mount(appHost);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(secFetched, 1, "stale sessionStorage cache without .own must trigger live refetch");
  const updatedCache = JSON.parse(ss.getItem("sec.sub.0001045810"));
  assert.ok(Array.isArray(updatedCache.own) && updatedCache.own.length === 3, "shared sec.sub cache must preserve .own for sec.js");
  assert.ok(appHost.innerHTML.includes("data-nt-hub-open"), "Today header should embed Notes Hub button");
  assert.ok(appHost.innerHTML.includes("内部人 Form 4") && appHost.innerHTML.includes("大股东 13D/13G"), "SEC section should show ownership scope pills");
  assert.ok(appHost.innerHTML.includes("sec-f-form4") && appHost.innerHTML.includes("sec-f-13d"), "all scope should render Form 4 & SC 13D badges");

  // 3. 点击切换到「仅内部人 Form 4」
  clickListeners.forEach((fn) => fn({
    target: {
      closest(sel) {
        if (sel.includes("[data-td-sec-scope]")) {
          return {
            hasAttribute: (k) => k === "data-td-sec-scope",
            getAttribute: (k) => (k === "data-td-sec-scope" ? "insider" : null)
          };
        }
        return null;
      }
    }
  }));
  assert.equal(T.getPrefs().secScope, "insider");
  assert.ok(appHost.innerHTML.includes("sec-f-form4") && appHost.innerHTML.includes("xslF345X05/wk-form4.xml"));
  assert.ok(!appHost.innerHTML.includes("sec-f-13d"), "insider scope should filter out 13D");

  // 4. 点击切换到「仅大股东 13D/13G」
  clickListeners.forEach((fn) => fn({
    target: {
      closest(sel) {
        if (sel.includes("[data-td-sec-scope]")) {
          return {
            hasAttribute: (k) => k === "data-td-sec-scope",
            getAttribute: (k) => (k === "data-td-sec-scope" ? "ownership" : null)
          };
        }
        return null;
      }
    }
  }));
  assert.equal(T.getPrefs().secScope, "ownership");
  assert.ok(appHost.innerHTML.includes("sec-f-13d") && appHost.innerHTML.includes("sec-f-13g"));
  assert.ok(!appHost.innerHTML.includes("sec-f-form4"), "ownership scope should filter out Form 4");
});

test("macro-calendar.js supports month grid view, keyword search, and watchlist/held-only earnings filter", async () => {
  const ls = makeStorage();
  const clickListeners = [];
  const appHost = { innerHTML: "" };
  const doc = {
    addEventListener(ev, fn) { if (ev === "click") clickListeners.push(fn); },
    querySelector(sel) { return sel === "#app" ? appHost : null; },
    getElementById() { return null; }
  };
  const win = {
    StockDash: {
      state: { tab: "calendar", data: null },
      watchlist: { isInWatchlist: (tk) => tk === "NVDA" },
      fetchJson: async (p) => {
        if (p === "data/fomc.json") {
          return {
            updatedAt: "2027-01-01T00:00:00Z",
            meetings: [{
              id: "fomc-20270127", year: 2027, monthLabel: "1 月", decisionDate: "2027-01-27",
              status: "scheduled", sep: false,
              beijing: { beijingDate: "2027-01-28", beijingTime: "03:00", beijingIso: "2027-01-28T03:00:00+08:00" }
            }]
          };
        }
        if (p === "data/stocks.json") {
          return {
            updatedAt: "2027-01-01T00:00:00Z",
            stocks: [
              { ticker: "NVDA", name: "英伟达", valuation: { nextEarnings: "2027-01-20（预计）" } },
              { ticker: "INTC", name: "英特尔", valuation: { nextEarnings: "2027-01-22（预计）" } }
            ]
          };
        }
        return { updatedAt: "2027-01-01T00:00:00Z", releases: [] };
      }
    },
    StockPortfolio: { getAll: () => ({}) },
    StockDashHooks: {}
  };
  const ctx = vm.createContext({
    window: win,
    document: doc,
    localStorage: ls,
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    RegExp,
    JSON,
    Promise,
    Intl,
    isFinite,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval() {}
  });
  vm.runInContext(read("macro-calendar.js"), ctx);
  const MC = win.StockMacroCalendar;
  assert.ok(MC && typeof MC.buildMonthGrid === "function" && typeof MC.filterEvents === "function");

  await MC.loadAll();
  MC.mount(appHost);

  // 1. buildMonthGrid：2027-01-01 为周五 -> 周一开头前置 4 格（2026-12-28..31），共 35 格
  const grid = MC.buildMonthGrid("2027-01", [
    { id: "e1", type: "FOMC", beijingDate: "2027-01-28", ts: Date.parse("2027-01-28T03:00:00+08:00") },
    { id: "e2", type: "EARNINGS", beijingDate: "2027-01-20", ts: Date.parse("2027-01-20T00:00:00+08:00") }
  ], "2027-01-02");
  assert.equal(grid.cells.length, 35);
  assert.equal(grid.cells[0].ymd, "2026-12-28");
  assert.equal(grid.cells[0].inMonth, false);
  assert.equal(grid.monthEventCount, 2);
  assert.equal(grid.cells.find((c) => c.ymd === "2027-01-02").isToday, true);
  assert.equal(grid.cells.find((c) => c.ymd === "2027-01-28").events.length, 1);

  // 2. filterEvents：仅自选财报过滤掉非自选 INTC，保留 NVDA 与宏观 FOMC；关键词检索有效
  const sampleEvs = [
    { id: "f1", type: "FOMC", year: 2027, title: "美联储 2027年1月 FOMC 议息会议", published: false, metrics: [] },
    { id: "e1", type: "EARNINGS", year: 2027, ticker: "NVDA", stockName: "英伟达", title: "英伟达 (NVDA) 预计财报日", published: false, metrics: [] },
    { id: "e2", type: "EARNINGS", year: 2027, ticker: "INTC", stockName: "英特尔", title: "英特尔 (INTC) 预计财报日", published: false, metrics: [] }
  ];
  const wlFiltered = MC.filterEvents(sampleEvs, { onlyWatchEarn: true });
  assert.deepEqual(wlFiltered.map((x) => x.id), ["f1", "e1"]);
  const qFiltered = MC.filterEvents(sampleEvs, { query: "nvda" });
  assert.deepEqual(qFiltered.map((x) => x.id), ["e1"]);

  // 3. 点击切换月历网格视图并验证 DOM 渲染
  clickListeners.forEach((fn) => fn({
    target: {
      closest(sel) {
        if (sel === "[data-mc-view]") return { getAttribute: () => "grid" };
        return null;
      }
    }
  }));
  assert.equal(MC.getState().ui.viewMode, "grid");
  assert.ok(appHost.innerHTML.includes("mc-cal-grid") && appHost.innerHTML.includes("mc-cal-ev"));
});

test("backup.js exports all local modules without secrets, parses with validation, and restores in replace/merge modes", () => {
  const ls = makeStorage();
  // 写入敏感凭据（绝不可出现在导出 JSON 中）
  ls.setItem("stockdash_gh_pat_v1", "ghp_SUPER_SECRET_TOKEN");
  ls.setItem("stockdash.finnhubKey.v1", "finnhub_SECRET_KEY");
  // 写入全量业务数据
  ls.setItem("stockdash.watchlist.v1", JSON.stringify({ version: 1, order: ["NVDA", "0700.HK"], custom: { "0700.HK": { symbol: "0700.HK", zh: "腾讯控股", market: "HK" } } }));
  ls.setItem("stockdash.compare.v1", JSON.stringify({ tickers: ["NVDA", "AMD"], range: "6M" }));
  ls.setItem("stockdash.screener.cards.v1", JSON.stringify([{ id: "c1", ticker: "AAPL" }]));
  ls.setItem("stockdash.today.prefs.v1", JSON.stringify({ movePct: 2, days: 14, secScope: "insider" }));
  ls.setItem("stockdash.klinePref", JSON.stringify({ tf: "week" }));
  ls.setItem("stockdash.theme", "dark");
  ls.setItem("stockdash.macroCal.fold.v1", JSON.stringify({ viewMode: "grid", onlyWatchEarn: true }));

  const importedPortfolio = [];
  const importedNotes = [];
  const bodyChildren = [];
  const doc = {
    activeElement: null,
    documentElement: {
      attrs: {},
      setAttribute(k, v) { this.attrs[k] = v; },
      classList: { add() {}, remove() {} }
    },
    body: { appendChild(el) { bodyChildren.push(el); }, removeChild() {} },
    createElement(tag) {
      return {
        tagName: tag.toUpperCase(),
        className: "",
        id: "",
        hidden: true,
        innerHTML: "",
        addEventListener() {},
        querySelector() { return null; }
      };
    },
    addEventListener() {},
    querySelector() { return null; }
  };
  const win = {
    StockDash: {
      bjToday: () => "2027-01-02",
      render() {}
    },
    StockPortfolio: {
      exportData: () => ({ NVDA: { ticker: "NVDA", shares: 10, avgCost: 120, trades: [{ side: "buy", shares: 10, price: 120 }] } }),
      exportMeta: () => ({ baseCur: "USD", cash: { USD: 5000 }, snaps: [{ date: "2027-01-02", nav: 6500 }] }),
      importData: (d, mode) => { importedPortfolio.push({ d, mode }); return { ok: true, count: Object.keys(d).length }; },
      importMeta: () => true
    },
    StockNotes: {
      exportData: () => ({ NVDA: { stance: "bull", targetPrice: 200 } }),
      importData: (d, mode) => { importedNotes.push({ d, mode }); return { ok: true, count: Object.keys(d).length }; }
    }
  };
  const ctx = vm.createContext({
    window: win,
    document: doc,
    localStorage: ls,
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    RegExp,
    JSON,
    Promise,
    isFinite,
    setTimeout,
    clearTimeout
  });
  vm.runInContext(read("backup.js"), ctx);
  const B = win.StockBackup;
  assert.ok(B && typeof B.collectBackup === "function");

  // 1. 导出备份：包含 8 个活跃模块，且绝不包含任何敏感密钥
  const docOut = B.collectBackup();
  const serialized = JSON.stringify(docOut);
  assert.equal(docOut.schema, B.SCHEMA);
  assert.ok(!serialized.includes("ghp_SUPER_SECRET_TOKEN"), "must NEVER export GitHub PAT");
  assert.ok(!serialized.includes("finnhub_SECRET_KEY"), "must NEVER export Finnhub API Key");
  const sum = B.summarizeBackup(docOut);
  assert.equal(sum.activeCount, 8);
  assert.ok(sum.modules.portfolio.text.includes("1 只持仓") && sum.modules.portfolio.text.includes("1 天净值快照"));

  // 2. 校验非法 JSON 报错 + 合法 JSON 解析
  assert.equal(B.parseBackupJson("{bad").ok, false);
  assert.equal(B.parseBackupJson(JSON.stringify({ foo: 1 })).ok, false);
  const parsed = B.parseBackupJson(serialized);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.summary.activeCount, 8);

  // 3. 合并模式恢复：保留现有标的与筛选卡并去重追加
  ls.setItem("stockdash.watchlist.v1", JSON.stringify({ version: 1, order: ["TSLA"], custom: {} }));
  ls.setItem("stockdash.screener.cards.v1", JSON.stringify([{ id: "c0", ticker: "MSFT" }]));
  const res = B.applyBackup(parsed.data, { mode: "merge", selected: ["watchlist", "portfolio", "notes", "screenerCards", "layoutPrefs"] });
  assert.equal(res.ok, true);
  const mergedWl = JSON.parse(ls.getItem("stockdash.watchlist.v1"));
  assert.deepEqual(mergedWl.order, ["TSLA", "NVDA", "0700.HK"]);
  const mergedCards = JSON.parse(ls.getItem("stockdash.screener.cards.v1"));
  assert.equal(mergedCards.length, 2);
  assert.equal(importedPortfolio[0].mode, "merge");
  assert.equal(importedNotes[0].mode, "merge");
  assert.equal(doc.documentElement.attrs["data-theme"], "dark");

  // 4. 打开备份中心弹窗渲染完整面板
  B.openModal();
  assert.equal(bodyChildren.length, 1);
  assert.ok(bodyChildren[0].innerHTML.includes("全量本地数据备份中心") && bodyChildren[0].innerHTML.includes("已自动排除 GitHub Token 与 Finnhub API Key"));
});

test("portfolio.js Direction 5: US F10 diagnostics, sortable table, curve range & late benchmark align, complete-quote snapshot guard, cash auto-link, trade undo/archive/CSV, and merge sync", async () => {
  const src = read("portfolio.js");
  const storage = makeStorage();
  const ss = makeStorage();
  // 预置筛选器缓存：CN 近 12 月每股派息 & US 行业/股息（另一个 US 股走 Eastmoney US F10 懒加载）
  ss.setItem("stockdash.screener.us.ext.v1", JSON.stringify({
    MSFT: { status: "ok", industry: "软件服务", divRate: 0.8 }
  }));
  ss.setItem("stockdash.screener.cn.ext.v1", JSON.stringify({
    "600519.SS": { status: "ok", ttmDivPerShare: 50, ttmHasBonusShare: false }
  }));

  const stockList = [
    { ticker: "NVDA", name: "英伟达", currency: "USD", market: "US", price: 150, dayPct: 2.0 },
    { ticker: "MSFT", name: "微软", currency: "USD", market: "US", price: 400, dayPct: -1.0 },
    { ticker: "600519.SS", name: "贵州茅台", currency: "CNY", market: "CN", price: 1000, dayPct: 1.0 }
  ];
  const win = {
    StockDash: {
      state: {
        tab: "overview",
        view: "overview",
        stocks: stockList,
        data: { fxRates: { USDHKD: 7.8, USDCNY: 7.0, USDKRW: 1350, updatedAt: "2027-01-02T10:00:00+08:00" } }
      },
      findStock(tk) { return this.state.stocks.find((x) => x.ticker === tk) || null; },
      baseStockMap() { return {}; },
      bjToday() { return "2027-01-02"; },
      render() {}
    },
    localStorage: storage,
    sessionStorage: ss,
    document: { addEventListener() {}, querySelector() { return null; }, getElementById() { return null; } },
    fetch(url) {
      if (url.includes("RPT_USF10_INFO_ORGPROFILE") && url.includes("NVDA")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ result: { data: [{ SECURITY_CODE: "NVDA", BELONG_INDUSTRY: "半导体" }] } }) });
      }
      if (url.includes("RPT_USF10_DATA_MAININDICATOR") && url.includes("NVDA")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ result: { data: [{ SECURITY_CODE: "NVDA", DIVIDEND_RATE: 0.04 }] } }) });
      }
      if (url.includes("cn_screener.json")) {
        const row = new Array(24).fill(null);
        row[0] = "600519.SS"; row[21] = "白酒Ⅱ";
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ rows: [row] }) });
      }
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    },
    TextEncoder,
    TextDecoder,
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    Intl
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  const P = win.StockPortfolio;

  // 1. 自由代码标准化（不破坏 normTicker）
  assert.equal(P.normInputTicker("600519"), "600519.SS");
  assert.equal(P.normInputTicker("000001"), "000001.SZ");
  assert.equal(P.normInputTicker("700"), "0700.HK");

  // 2. 现金自动联动 + 完整流水建仓、分红、撤回重算、全仓清仓归档
  assert.equal(P.setCashMap({ USD: 50000, HKD: 0, CNY: 0, KRW: 0 }), true);
  const b1 = P.recordTrade("NVDA", { side: "buy", shares: 100, price: 100, fee: 10, date: "2026-11-01", linkCash: true });
  assert.equal(b1.ok, true);
  assert.equal(P.getMeta().cash.USD, 39990, "buy with linkCash should deduct shares*price+fee");
  const b2 = P.recordTrade("NVDA", { side: "buy", shares: 50, price: 130, fee: 0, date: "2026-11-15", linkCash: true });
  assert.equal(b2.ok, true);
  assert.equal(P.getMeta().cash.USD, 33490);
  const d1 = P.recordTrade("NVDA", { side: "dividend", amount: 120, date: "2026-12-01", note: "Q3分红", linkCash: true });
  assert.equal(d1.ok, true);
  assert.equal(P.getMeta().cash.USD, 33610, "dividend with linkCash should add cash");
  // 撤回第二笔买入（b2）-> 重放剩余流水，持股回到 100、均价回到 100.10、分红保留 120
  const undoB2 = P.deleteTrade("NVDA", b2.trade.id, "active");
  assert.equal(undoB2.ok, true);
  assert.equal(P.get("NVDA").shares, 100);
  assert.ok(Math.abs(P.get("NVDA").avgCost - 100.1) < 1e-6);
  assert.equal(P.get("NVDA").dividendTotal, 120);

  // 建仓 MSFT（10 股 @ 350）和 600519.SS（7 股 @ 900），再加一只暂缺行情的标的验证自动快照保护
  assert.equal(P.set("MSFT", { shares: 10, avgCost: 350, currency: "USD" }), true);
  assert.equal(P.set("600519.SS", { shares: 7, avgCost: 900, currency: "CNY" }), true);
  assert.equal(P.set("UNPRICED", { shares: 10, avgCost: 50, currency: "USD" }), true);
  P.renderOverviewPanel();
  assert.equal(P.getSnapshots().length, 0, "auto snapshot must NOT write when any holding lacks a valid price");
  assert.equal(P.remove("UNPRICED"), true);

  // 3. 全部持仓有价 -> 自动快照落盘，且触发 NVDA 美股 F10 + CN 筛选缓存懒加载
  const html = P.renderOverviewPanel();
  assert.equal(P.getSnapshots().length, 1, "auto snapshot should record once all holdings have valid prices");
  await new Promise((r) => setTimeout(r, 30));
  const groups = P.computeGroups();
  const sum = P.computeSummary(groups);
  const diag = P.computeDiagnostics(groups, sum);
  assert.equal(diag.indCoveredCount, 3, "NVDA (US F10), MSFT (screener cache), and 600519.SS (CN screener) should all resolve industry");
  assert.ok(diag.industries.some((x) => x.name === "半导体") && diag.industries.some((x) => x.name === "软件服务") && diag.industries.some((x) => x.name === "白酒Ⅱ"));
  assert.equal(diag.yieldCoveredCount, 3, "all 3 holdings should resolve real dividend yields (US F10 + screener cache + CN TTM)");
  const html2 = P.renderOverviewPanel();
  assert.ok(html2.includes("覆盖加权") && html2.includes("全组合"), "diagnostics card should show both covered weighted yield and portfolio-wide yield");
  assert.ok(html2.includes("当日盈亏") && html2.includes("综合回报") && html2.includes("交易流水"), "overview table should render dayPnl, totalReturn, and ledger trigger");

  // 4. 表头排序验证（按当日盈亏升序：MSFT -40 排在 NVDA +294.12 之前）
  assert.equal(P.setSort("dayPnl"), true); // default desc
  let usdItems = P.computeGroups().find((g) => g.currency === "USD").items;
  assert.equal(usdItems[0].ticker, "NVDA");
  assert.equal(P.setSort("dayPnl"), true); // toggle asc
  usdItems = P.computeGroups().find((g) => g.currency === "USD").items;
  assert.equal(usdItems[0].ticker, "MSFT");

  // 5. 净值曲线区间筛选 + 超过基准历史起点时自动向后对齐（不再整条基准消失）
  assert.equal(P.upsertSnapshot({ date: "2024-01-05", baseCur: "USD", totalAssets: 40000, manual: true }), true);
  assert.equal(P.upsertSnapshot({ date: "2026-12-01", baseCur: "USD", totalAssets: 50000, manual: true }), true);
  assert.equal(P.upsertSnapshot({ date: "2027-01-02", baseCur: "USD", totalAssets: 60000, manual: true }), true);
  const shortBench = [
    { date: "2026-12-01", close: 500 },
    { date: "2027-01-02", close: 550 } // +10%
  ];
  const fullCurve = P.buildEquityCurve(P.getSnapshots(), shortBench, "ALL");
  assert.equal(fullCurve.hasBench, true, "benchmark should align from first overlapping snapshot even when earliest snapshot predates benchmark history");
  assert.equal(fullCurve.benchAlignedFrom, "2026-12-01");
  assert.ok(Math.abs(fullCurve.benchReturn - 10) < 1e-6);
  // 2026-12-01 (50000) -> 2027-01-02 (60000) = +20%, bench +10% => overlapping alpha +10%
  assert.ok(Math.abs(fullCurve.alpha - 10) < 1e-6);
  const ytdCurve = P.buildEquityCurve(P.getSnapshots(), shortBench, "1M");
  assert.equal(ytdCurve.count, 1, "1M range should filter snapshots within 31 days of latest snapshot");
  const curveHtml = P.renderOverviewPanel();
  assert.ok(curveHtml.includes('preserveAspectRatio="xMidYMid meet"'), "equity curve SVG must not use preserveAspectRatio='none'");

  // 6. 全仓清仓自动归档全部流水到 meta.closedTrades + CSV 导出 + 合并导入保留快照与归档流水
  const sellAll = P.recordTrade("NVDA", { side: "sell", shares: 100, price: 150, fee: 0, date: "2027-01-02", linkCash: true });
  assert.equal(sellAll.ok, true);
  assert.equal(sellAll.closed, true);
  assert.equal(P.getMeta().cash.USD, 48610, "sell with linkCash should add proceeds");
  const closedList = P.getAllTrades({ ticker: "NVDA" });
  assert.equal(closedList.length, 3, "all 3 NVDA trades (buy, dividend, final sell) should be archived in closedTrades");
  assert.ok(closedList.every((t) => t.source === "closed"));
  const csv = P.exportTradesCsv();
  assert.ok(csv.startsWith("\uFEFF日期,持仓状态") && csv.includes("NVDA") && csv.includes("现金分红"));

  // 合并导入保留现有快照与持仓并追加新条目
  const mergeRes = P.importData({
    v: 2,
    p: { AAPL: { shares: 20, avgCost: 200, currency: "USD" } },
    m: { snaps: [{ date: "2026-12-15", baseCur: "USD", totalAssets: 55000, manual: true }] }
  }, "merge");
  assert.equal(mergeRes.ok, true);
  assert.ok(P.get("MSFT") && P.get("AAPL"), "merge import must preserve existing MSFT while adding AAPL");
  assert.equal(P.getSnapshots().length, 4, "merge import must merge snapshots by date instead of overwriting");

  // 撤回归档卖出流水应回冲 closedRealized
  const prevClosedReal = P.getMeta().closedRealized.USD;
  const sellArchived = closedList.find((t) => t.side === "sell");
  const delClosed = P.deleteTrade("NVDA", sellArchived.id, "closed");
  assert.equal(delClosed.ok, true);
  assert.ok(Math.abs(P.getMeta().closedRealized.USD - (prevClosedReal - sellArchived.realized)) < 0.02);
});

test("kline.js Direction 6: period-aware ranges, zero-fetch in-memory reslice, VOL MA5/MA20 & vol ratio, dividend D marker & fee, badge anti-overlap, keyboard pin/unpin, and KR RS guard", async () => {
  const src = read("kline.js");
  const storage = makeStorage();
  let fetchCount = 0;
  let spyFetched = false;

  // 构造 80 根美股日线（足够触发 MA20 / VOL MA20 与 1M/3M 内存切换）
  const bars = [];
  const startMs = Date.UTC(2026, 6, 1);
  for (let i = 0; i < 80; i++) {
    const dt = new Date(startMs + i * 86400000);
    const d = dt.toISOString().slice(0, 10);
    const base = 100 + i * 0.5;
    bars.push([d, (base - 0.8).toFixed(2), base.toFixed(2), (base + 1.5).toFixed(2), (base - 1.5).toFixed(2), String(1000 + (i % 7) * 200)]);
  }
  const latestDate = bars[bars.length - 1][0];
  const divDate = bars[bars.length - 3][0];

  const docListeners = {};
  const makeEl = () => ({
    innerHTML: "",
    textContent: "",
    style: {},
    attrs: {},
    classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, toggle(c, v) { if (v) this._s.add(c); else this._s.delete(c); }, contains(c) { return this._s.has(c); } },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    hasAttribute(k) { return k in this.attrs; },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { left: 0, width: 600, top: 0, height: 300 }; }
  });

  const win = {
    localStorage: storage,
    document: {
      documentElement: { getAttribute: () => "light" },
      activeElement: null,
      addEventListener(ev, fn) { (docListeners[ev] = docListeners[ev] || []).push(fn); },
      removeEventListener(ev, fn) {
        if (!docListeners[ev]) return;
        docListeners[ev] = docListeners[ev].filter((f) => f !== fn);
      },
      querySelector() { return null; }
    },
    getComputedStyle: () => ({ getPropertyValue: () => "#2563eb" }),
    fetch(url) {
      fetchCount++;
      if (String(url).includes("SPY")) spyFetched = true;
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ data: { "usNVDA.OQ": { qfqday: bars } } })
      });
    },
    StockPortfolio: {
      get: (tk) => tk === "NVDA" ? {
        shares: 100,
        avgCost: 138,
        currency: "USD",
        trades: [
          { side: "dividend", date: divDate, shares: 0, price: 0, amount: 25, fee: 0, note: "季度现金分红" },
          { side: "buy", date: latestDate, shares: 10, price: 139, fee: 1.5, note: "加仓" }
        ]
      } : null
    },
    StockNotes: {
      get: () => ({ targetPrice: 140, stopPrice: 137 })
    },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => fn(),
    cancelAnimationFrame: () => {}
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  const K = win.StockKline;

  // 1. 周期感知区间表 & 参考线标签防重叠算法
  assert.deepEqual(Array.from(K.rangeOptsFor("day"), (x) => x[0]), ["1M", "3M", "6M", "1Y", "ALL"]);
  assert.deepEqual(Array.from(K.rangeOptsFor("week"), (x) => x[0]), ["3M", "6M", "1Y", "3Y", "ALL"]);
  assert.deepEqual(Array.from(K.rangeOptsFor("month"), (x) => x[0]), ["1Y", "3Y", "ALL"]);

  const resolvedYs = K.resolveRefBadgeYs([
    { key: "target", py: 100 },
    { key: "cost", py: 101 },
    { key: "stop", py: 102 }
  ], 10, 220, 16);
  assert.ok(resolvedYs.cost - resolvedYs.target >= 18, "badges must be separated by at least badgeH + 2");
  assert.ok(resolvedYs.stop - resolvedYs.cost >= 18, "third badge must also be separated");

  // 2. 挂载美股 K 线，验证 VOL MA5/MA20、分红 D 标点、手续费提示、内存零请求切区间
  const readoutEl = makeEl();
  const readoutListeners = [];
  readoutEl.addEventListener = (_ev, fn) => readoutListeners.push(fn);
  const indStripEl = makeEl();
  const subReadoutEl = makeEl();
  const svgListeners = {};
  const svgEl = makeEl();
  svgEl.addEventListener = (ev, fn) => { (svgListeners[ev] = svgListeners[ev] || []).push(fn); };
  svgEl.querySelector = (sel) => (sel === ".kx-sub-readout" ? subReadoutEl : null);
  const plotEl = makeEl();
  plotEl.clientWidth = 600;
  plotEl.querySelector = (sel) => (sel === "svg" ? svgEl : null);
  const footEl = makeEl();
  const auxEl = makeEl();
  const toolsListeners = [];
  const toolsEl = makeEl();
  toolsEl.addEventListener = (_ev, fn) => toolsListeners.push(fn);
  const rangeSegEl = makeEl();
  const host = makeEl();
  host.isConnected = true;
  host.clientWidth = 600;
  host.querySelector = (sel) => {
    if (sel === "#kx-readout") return readoutEl;
    if (sel === "#kx-ind-strip") return indStripEl;
    if (sel === "#kx-plot") return plotEl;
    if (sel === "#kx-foot") return footEl;
    if (sel === "#kx-aux-toggles") return auxEl;
    if (sel === ".kx-tools") return toolsEl;
    if (sel === "[data-kx-range-seg]") return rangeSegEl;
    return null;
  };
  host.querySelectorAll = () => [];

  K.mount(host, { market: "US", symbol: "NVDA", ex: "NASDAQ", currency: "USD", name: "英伟达", usDirectSuffix: "NVDA.OQ" });
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(fetchCount, 1, "initial mount should fetch OHLCV once");
  assert.ok(plotEl.innerHTML.includes("kx-vol-ma5") && plotEl.innerHTML.includes("kx-vol-ma20"), "VOL pane should draw MA5 and MA20 lines");
  assert.ok(subReadoutEl.textContent.includes("MA5") && subReadoutEl.textContent.includes("量比"), "VOL readout should include MA5 and volume ratio");
  assert.ok(plotEl.innerHTML.includes("kx-tr-marker is-div") && plotEl.innerHTML.includes(">D<"), "dividend trade should draw D marker");
  assert.ok(readoutEl.innerHTML.includes("(费 $1.50)") && readoutEl.innerHTML.includes("<i>幅</i>"), "readout should show trade fee and bar amplitude");
  assert.ok(readoutEl.innerHTML.includes("区间涨跌"), "default latest readout should show view window summary");

  // 内存零请求切区间（6M -> 1M）
  toolsListeners.forEach((fn) => fn({
    target: {
      closest: () => ({
        hasAttribute: (k) => k === "data-kx-range",
        getAttribute: (k) => (k === "data-kx-range" ? "1M" : null)
      })
    }
  }));
  assert.equal(fetchCount, 1, "switching range should slice in-memory without re-fetching");

  // refreshOverlays 不应触发重新拉取
  assert.equal(K.refreshOverlays(host), true);
  assert.equal(fetchCount, 1, "refreshOverlays must redraw without re-fetching");

  // 键盘左移自动锁定并显示返回最新按钮，Esc 解锁
  (docListeners.keydown || []).forEach((fn) => fn({ key: "ArrowLeft", preventDefault() {} }));
  assert.ok(readoutEl.innerHTML.includes("已锁定") && readoutEl.innerHTML.includes('data-kx-unpin="1"'), "ArrowLeft should pin readout and show unpin button");
  (docListeners.keydown || []).forEach((fn) => fn({ key: "Escape", preventDefault() {} }));
  assert.ok(!readoutEl.innerHTML.includes("已锁定") && readoutEl.innerHTML.includes("最新"), "Escape should unpin back to latest bar");

  // 卸载应移除 document keydown 监听器
  K.unmount(host);
  assert.equal((docListeners.keydown || []).length, 0, "unmount must remove document keydown listener");

  // 3. 韩股 RS 强弱副图优雅降级（不请求 SPY）
  toolsListeners.length = 0;
  const krBars = bars.slice(0, 30).map((r) => ({ d: r[0], o: Number(r[1]), c: Number(r[2]), h: Number(r[3]), l: Number(r[4]), v: Number(r[5]) }));
  K.mount(host, { market: "KR", symbol: "000660.KS", ex: "KRX", currency: "KRW", name: "SK 海力士", local: { daily: krBars } });
  await new Promise((r) => setTimeout(r, 30));
  toolsListeners.forEach((fn) => fn({
    target: {
      closest: () => ({
        hasAttribute: (k) => k === "data-kx-sub",
        getAttribute: (k) => (k === "data-kx-sub" ? "RS" : null)
      })
    }
  }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(spyFetched, false, "KR market RS mode must not fetch SPY benchmark");
  assert.ok(plotEl.innerHTML.includes("暂不支持韩股基准指数对比") && subReadoutEl.textContent.includes("暂不支持韩股基准指数"), "KR RS mode should show unsupported notice");
  K.unmount(host);
});

test("compare.js Direction 6: calendar-aligned YTD & holiday carry-forward, annVol/Calmar, screener divYield & peFwd, correlation matrix, presets, and CSV/Markdown export", () => {
  const src = read("compare.js");
  const storage = makeStorage();
  const ss = makeStorage();
  ss.setItem("stockdash.screener.us.ext.v1", JSON.stringify({ MSFT: { status: "ok", divRate: 0.78 } }));
  ss.setItem("stockdash.screener.cn.ext.v1", JSON.stringify({ "600519.SS": { status: "ok", ttmDivPerShare: 50, ttmHasBonusShare: false } }));

  const win = {
    StockDash: {
      state: {
        stocks: [
          { ticker: "NVDA", name: "英伟达", currency: "USD", price: 140, dayPct: 1.5, valuation: { peTtm: 45, peFwd: 30, pb: 48 } },
          { ticker: "MSFT", name: "微软", currency: "USD", price: 420, dayPct: 0.5, valuation: { peTtm: 34, peFwd: 29, pb: 12 } },
          { ticker: "600519.SS", name: "贵州茅台", currency: "CNY", price: 1500, dayPct: 0.2, valuation: { peTtm: 22, pb: 8.2 } }
        ]
      },
      findStock(tk) { return this.state.stocks.find((x) => x.ticker === tk) || null; },
      baseStockMap() { return {}; },
      render() {}
    },
    StockPortfolio: {
      getAll: () => ({
        MSFT: { ticker: "MSFT", shares: 50, avgCost: 300 },
        NVDA: { ticker: "NVDA", shares: 100, avgCost: 100 },
        "600519.SS": { ticker: "600519.SS", shares: 5, avgCost: 1400 }
      })
    },
    localStorage: storage,
    sessionStorage: ss,
    document: { addEventListener() {}, querySelector() { return null; } },
    setTimeout,
    clearTimeout
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  const C = win.StockCompare;

  // 1. 跨市场自然日历窗口对齐 + YTD + 休市沿用 + 波动率/收益回撤比
  const usBars = [
    { d: "2025-12-30", c: 90 },
    { d: "2026-01-02", c: 100 },
    { d: "2026-01-05", c: 105 },
    { d: "2026-01-06", c: 110 },
    { d: "2026-01-07", c: 104 },
    { d: "2026-01-08", c: 112 },
    { d: "2026-01-09", c: 118 },
    { d: "2026-01-12", c: 120 }
  ];
  // 模拟 A 股在 2026-01-06 休市，且在 2025-12-30 有跨年旧数据（YTD 应过滤 2025 数据）
  const cnBars = [
    { d: "2025-12-30", c: 1400 },
    { d: "2026-01-02", c: 1500 },
    { d: "2026-01-05", c: 1470 },
    { d: "2026-01-07", c: 1530 },
    { d: "2026-01-08", c: 1490 },
    { d: "2026-01-09", c: 1460 },
    { d: "2026-01-12", c: 1440 }
  ];
  const ytd = C.buildNormalizedSeries([
    { ticker: "NVDA", name: "英伟达", currency: "USD", bars: usBars },
    { ticker: "600519.SS", name: "贵州茅台", currency: "CNY", bars: cnBars }
  ], "YTD");

  assert.equal(ytd.cutoffDate, "2026-01-01");
  assert.equal(ytd.dates[0], "2026-01-02", "YTD must exclude 2025 bars for both markets");
  assert.equal(ytd.series[1].byDate["2026-01-06"], undefined, "CN stock should have no exact bar on holiday");
  assert.equal(ytd.series[1].carryByDate["2026-01-06"].carried, true, "CN stock should carry forward on holiday");
  assert.equal(ytd.series[1].carryByDate["2026-01-06"].c, 1470);
  assert.ok(ytd.series[0].annVolPct > 0, "annVolPct should be computed for >= 5 daily returns");
  assert.ok(ytd.series[0].calmarRatio > 0, "calmarRatio should be positive when return > 0 and drawdown < -0.1%");

  // 2. 相关性矩阵验证（同向 = +1，反向 = -1，样本不足 = null）
  const corrInputs = C.buildNormalizedSeries([
    { ticker: "A", name: "A", bars: [
      { d: "2026-05-01", c: 100 }, { d: "2026-05-02", c: 102 }, { d: "2026-05-03", c: 101 },
      { d: "2026-05-04", c: 104 }, { d: "2026-05-05", c: 103 }, { d: "2026-05-06", c: 106 }
    ] },
    { ticker: "B", name: "B", bars: [
      { d: "2026-05-01", c: 50 }, { d: "2026-05-02", c: 51 }, { d: "2026-05-03", c: 50.5 },
      { d: "2026-05-04", c: 52 }, { d: "2026-05-05", c: 51.5 }, { d: "2026-05-06", c: 53 }
    ] },
    { ticker: "C", name: "C", bars: [
      { d: "2026-05-01", c: 100 }, { d: "2026-05-02", c: 98 }, { d: "2026-05-03", c: 98.960784 },
      { d: "2026-05-04", c: 96.021355 }, { d: "2026-05-05", c: 96.944637 }, { d: "2026-05-06", c: 94.120958 }
    ] }
  ], "1M");
  const corr = C.computeCorrelationMatrix(corrInputs.series);
  assert.equal(corr.matrix[0][0].r, 1);
  assert.ok(corr.matrix[0][1].r > 0.999, "proportional series should have correlation ~ +1");
  assert.ok(corr.matrix[0][2].r < -0.99, "opposite series should have correlation ~ -1");

  // 3. buildPeerProfile 补齐 peFwd、PB 与美/A 股筛选器股息率缓存
  const pMsft = C.buildPeerProfile("MSFT", ytd.series[0]);
  const pCn = C.buildPeerProfile("600519.SS", ytd.series[1]);
  assert.equal(pMsft.peFwd, 29);
  assert.equal(pMsft.pb, 12);
  assert.equal(pMsft.divYield, 0.78);
  assert.ok(Math.abs(pCn.divYield - 3.33) < 0.02, "CN screener TTM dividend per share should compute ~3.33% yield");

  // 4. 一键预设与 CSV / Markdown 导出
  const prAi = C.applyPreset("ai");
  assert.equal(prAi.ok, true);
  assert.deepEqual(Array.from(C.getList()), ["NVDA", "AMD", "AVGO", "TSM"]);
  const prPort = C.applyPreset("port");
  assert.equal(prPort.ok, true);
  assert.deepEqual(Array.from(C.getList()), ["MSFT", "NVDA", "600519.SS"], "port preset should rank holdings by cost value");

  const csv = C.exportCsv([pMsft, pCn], corr, "YTD");
  assert.ok(csv.includes("预期市盈率 PE (Fwd)") && csv.includes("年化波动率") && csv.includes("收益回撤比") && csv.includes("日收益相关性"));
  const md = C.exportMarkdown([pMsft, pCn], corr, "YTD");
  assert.ok(md.includes("# 多股横向对比（区间：今年）") && md.includes("## 日收益相关性矩阵") && md.includes("MSFT"));
});

test("screener.js Direction 7: fixes fetchUsExt sort params, batch-add rank order, CN bank GM guard, mini K-line MA20 bounds, wires industry/quality filters & sorts, and reuses StockKline.load with lean sessionStorage", async () => {
  const src = read("screener.js");
  const appListeners = new Map();
  const appEl = makeEl("div");
  appEl.addEventListener = (ev, fn) => {
    if (!appListeners.has(ev)) appListeners.set(ev, []);
    appListeners.get(ev).push(fn);
  };
  const doc = {
    documentElement: makeEl("html"),
    body: makeEl("body"),
    activeElement: null,
    createElement: (tag) => makeEl(tag),
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };

  let usMainUrl = "";
  let stockKlineLoadCalls = 0;

  const universePayload = {
    rows: [
      ["AAA", "甲公司", "AAA Corp", "NASDAQ", "US"],
      ["BBB", "乙公司", "BBB Corp", "NASDAQ", "US"],
      ["CCC", "丙公司", "CCC Corp", "NYSE", "US"],
      ["600036.SS", "招商银行", "CMB", "SSE", "CN"],
      ["600519.SS", "贵州茅台", "Moutai", "SSE", "CN"],
      ["0700.HK", "腾讯控股", "Tencent", "HKEX", "HK"],
      ["0005.HK", "汇丰控股", "HSBC", "HKEX", "HK"],
    ],
  };
  const usPayload = {
    updatedAt: "2027-01-02T00:00:00Z",
    universeUsCount: 3,
    coveredCount: 3,
    rows: [
      // OCF 排序：AAA(300) > BBB(200) > CCC(100)
      ["AAA", "0000000001", "NASDAQ", "FY2026", "2026-12-31", 300e9, 10e9, 290e9, 500e9, 400e9, 25, 100e9, 300e9, 60, 20, 50e9, 600e9, 180e9, 420e9, 30, 20e9, "", "US", "2026-12-31"],
      ["BBB", "0000000002", "NASDAQ", "FY2026", "2026-12-31", 200e9, 10e9, 190e9, 400e9, 380e9, 5.3, 40e9, 100e9, 25, 10, 20e9, 500e9, 350e9, 150e9, 70, 5e9, "", "US", "2026-12-31"],
      ["CCC", "0000000003", "NYSE", "FY2026", "2026-12-31", 100e9, 5e9, 95e9, 300e9, 290e9, 3.4, 60e9, 150e9, 50, 20, 40e9, 400e9, 160e9, 240e9, 40, 10e9, "", "US", "2026-12-31"],
    ],
  };
  const cnPayload = {
    updatedAt: "2027-01-02T00:00:00Z",
    universeCnCount: 2,
    coveredCount: 2,
    rows: [
      ["600036.SS", "600036", "SSE", "FY2025", "2025-12-31", 200e9, 5e9, 195e9, 330e9, 325e9, 1.5, 148e9, 147e9, 150e9, 45.0, 44.8, 500e9, 11000e9, 9900e9, 1100e9, 90.0, "银行", "2026-03-30", "2025-12-31"],
      ["600519.SS", "600519", "SSE", "FY2025", "2025-12-31", 60e9, 3e9, 57e9, 170e9, 160e9, 6.2, 82e9, 82e9, 155e9, 91.2, 48.2, 50e9, 300e9, 50e9, 250e9, 16.7, "白酒Ⅱ", "2026-04-17", "2025-12-31"],
    ],
  };
  const hkPayload = {
    updatedAt: "2027-01-02T00:00:00Z",
    universeHkCount: 2,
    coveredCount: 2,
    rows: [
      ["0700.HK", "00700", "HKEX", "FY2025", "2025-12-31", 300e9, 25e9, null, 750e9, 660e9, 13.6, 224e9, 56.2, 30.6, 21.1, 141e9, 2000e9, 800e9, 1200e9, 40.0, "软件服务", 5.3, 1.51, "一般企业", 1],
      ["0005.HK", "00005", "HKEX", "FY2025", "2025-12-31", 200e9, 30e9, 170e9, 450e9, 445e9, 1.1, 148e9, null, 35.9, 11.0, 300e9, 22000e9, 20500e9, 1500e9, 93.2, "银行", 5.8, 4.8, "银行", 0],
    ],
  };

  const sharedBars = [];
  for (let i = 0; i < 160; i++) {
    const dt = new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString().slice(0, 10);
    // 构造前 20 根极高（300）随后骤降至 100，用于验证 MA20 不超出 SVG 价格区
    const px = i < 30 ? 300 : 100 + (i % 5);
    sharedBars.push({ d: dt, o: px, h: px + 2, l: px - 2, c: px, v: 10000 });
  }

  const mockFetch = (url) => {
    const u = String(url);
    if (u.includes("RPT_USF10_DATA_MAININDICATOR")) usMainUrl = u;
    if (u.includes("universe")) return Promise.resolve({ ok: true, json: () => Promise.resolve(universePayload) });
    if (u.includes("us_screener")) return Promise.resolve({ ok: true, json: () => Promise.resolve(usPayload) });
    if (u.includes("cn_screener")) return Promise.resolve({ ok: true, json: () => Promise.resolve(cnPayload) });
    if (u.includes("hk_screener")) return Promise.resolve({ ok: true, json: () => Promise.resolve(hkPayload) });
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, result: { data: [] } }) });
  };

  const storage = makeStorage();
  storage.setItem("stockdash.screener.market.v1", "US");
  storage.setItem("stockdash.screener.cards.v1", JSON.stringify([]));
  const ss = makeStorage();
  const win = {
    document: doc,
    localStorage: storage,
    sessionStorage: ss,
    setTimeout,
    clearTimeout,
    StockKline: {
      load: () => {
        stockKlineLoadCalls++;
        return Promise.resolve({ bars: sharedBars, source: "tencent" });
      },
    },
    StockDashHooks: {},
    StockDash: {
      state: { tab: "screener", config: { watchlist: [] } },
      safeUrl: (u) => (/^https?:\/\//i.test(u || "") ? u : "#"),
      fetchJson: (url) => mockFetch(url).then((r) => r.json()),
    },
    fetch: mockFetch,
  };
  win.window = win;
  vm.runInContext(src, vm.createContext(win));
  const S = win.StockScreener;

  win.StockDashHooks.renderScreener(appEl);
  await new Promise((r) => setTimeout(r, 40));

  // 1. 批量添加前 6 保持排序顺位（AAA 排第 1，不再被 unshift 倒序成 CCC 在前）
  (appListeners.get("click") || []).forEach((fn) => fn({
    stopPropagation() {},
    target: { closest: (sel) => (sel === "[data-sc-batch]" ? { getAttribute: () => "6" } : null) },
  }));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(JSON.parse(storage.getItem("stockdash.screener.cards.v1")), ["AAA", "BBB", "CCC"], "batch add must preserve ranked order (AAA first)");

  // 2. fetchUsExt 必须携带 REPORT_DATE 倒序参数，且复用了 StockKline.load，且 sessionStorage 瘦身不落盘 kline 数组
  assert.ok(usMainUrl.includes("sortColumns=REPORT_DATE") && usMainUrl.includes("sortTypes=-1"), "fetchUsExt RPT_USF10_DATA_MAININDICATOR must sort by REPORT_DATE desc");
  assert.ok(stockKlineLoadCalls >= 3, "screener should delegate K-line fetch to StockKline.load when available");
  const savedUsExt = JSON.parse(ss.getItem("stockdash.screener.us.ext.v1") || "{}");
  assert.deepEqual(savedUsExt.AAA.kline, [], "sessionStorage ext cache must strip heavy kline array");
  assert.equal(savedUsExt.AAA.klineStatus, "idle");
  assert.ok(savedUsExt.AAA.lastClose > 0, "sessionStorage ext cache must preserve lastClose");

  // 3. 迷你 K 线 MA20 纵向坐标严格落在价格区 [padT=8, padT+priceH=96] 内，不越界不压成交量区
  const miniHtml = S.renderMiniKline({ status: "ok", klineStatus: "ok", kline: sharedBars }, "6M", "AAA", "USD");
  const polyMatch = /points="([^"]+)"/.exec(miniHtml);
  assert.ok(polyMatch, "mini K-line should draw MA20 polyline");
  polyMatch[1].split(" ").forEach((pt) => {
    const y = Number(pt.split(",")[1]);
    assert.ok(y >= 8 && y <= 96, "MA20 Y coordinate (" + y + ") must stay inside price pane [8, 96]");
  });

  // 4. 美股质量筛选（毛利率 >= 35% 过滤掉 BBB 的 25%，负债率 <= 50% 过滤掉 BBB 的 70%）
  (appListeners.get("click") || []).forEach((fn) => fn({
    stopPropagation() {},
    target: { closest: (sel) => (sel === "[data-sc-qual]" ? { getAttribute: () => "gm_35" } : null) },
  }));
  assert.deepEqual(Array.from(S.filteredRows(), (r) => r.sym), ["AAA", "CCC"]);

  // 5. 切到 A 股验证银行毛利率保护（分析文案与卡片渲染均不输出银行毛利率）与行业筛选
  (appListeners.get("click") || []).forEach((fn) => fn({
    stopPropagation() {},
    target: { closest: (sel) => (sel === "[data-sc-market]" ? { getAttribute: () => "CN" } : null) },
  }));
  await new Promise((r) => setTimeout(r, 40));
  const bankAna = S.analyzeCnCompany({ ind: "银行", gm: 45, nm: 44.8, ni: 148e9, ocf: 200e9, fcf: 195e9, dta: 90 });
  assert.ok(!bankAna.strengths.some((t) => t.includes("毛利率")), "CN bank analysis must guard against gross margin");
  (appListeners.get("change") || []).forEach((fn) => fn({
    target: { closest: (sel) => (sel === "[data-sc-ind]" ? { value: "白酒Ⅱ" } : null) },
  }));
  assert.deepEqual(Array.from(S.filteredRows(), (r) => r.sym), ["600519.SS"], "CN industry filter should match 白酒Ⅱ");

  // 6. 切到港股验证 ROE / 股息率排序与筛选
  (appListeners.get("click") || []).forEach((fn) => fn({
    stopPropagation() {},
    target: { closest: (sel) => (sel === "[data-sc-market]" ? { getAttribute: () => "HK" } : null) },
  }));
  await new Promise((r) => setTimeout(r, 40));
  (appListeners.get("change") || []).forEach((fn) => fn({
    target: { closest: (sel) => (sel === "[data-sc-sort]" ? { value: "div_desc" } : null) },
  }));
  assert.deepEqual(Array.from(S.filteredRows(), (r) => r.sym), ["0005.HK", "0700.HK"], "HK div_desc sort should place higher dividend yield first");
  (appListeners.get("click") || []).forEach((fn) => fn({
    stopPropagation() {},
    target: { closest: (sel) => (sel === "[data-sc-qual]" ? { getAttribute: () => "roe_15" } : null) },
  }));
  assert.deepEqual(Array.from(S.filteredRows(), (r) => r.sym), ["0700.HK"], "HK roe_15 filter should keep ROE >= 15% only");
});

test("livequote.js + search.js Direction 8: deduplicates concurrent CNBC/Tencent fetches, reuses TTL quotes, seeds StockLiveQuotes safely, and delegates fetchKline to StockKline.load", async () => {
  const lqSrc = read("livequote.js");
  const searchSrc = read("search.js");
  const fetchCalls = [];
  let resolveCnbc;
  let resolveGt;
  const gtPayload = new TextEncoder().encode(
    'v_usAAPL="200~苹果~AAPL.OQ~235.50~230.00~231.00~50000000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~2027-01-02 16:00:00~5.50~2.39~236.00~230.50~USD~0~0~1.2~34.2~0~0~0~0~35000~35500~0~6.88~240.00~164.00~0~48.5";'
  );
  const cnbcPayload = {
    FormattedQuoteResult: {
      FormattedQuote: {
        symbol: "NVDA",
        last: "150.25",
        previous_day_closing: "145.00",
        change: "5.25",
        change_pct: "3.62",
        realTime: "true",
        curmktstatus: "POST_MKT",
        currencyCode: "USD",
        last_time: "2027-01-02T16:00:00.000-0500",
        timeZone: "EST",
        ExtendedMktQuote: {
          type: "POST_MKT",
          last: "151.10",
          change: "0.85",
          change_pct: "0.57",
          last_timedate: "01-02 16:30 EST",
          volume: "1.2M"
        }
      }
    }
  };

  let klineLoadCalls = 0;
  const stubEl = () => ({
    innerHTML: "", hidden: false, style: {}, dataset: {}, value: "",
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {}, setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
    querySelector() { return null; }, querySelectorAll() { return []; }, appendChild() {}, focus() {}, blur() {}
  });
  const doc = {
    hidden: false,
    documentElement: stubEl(),
    body: stubEl(),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => stubEl(),
    addEventListener() {},
    dispatchEvent() {}
  };
  const win = {
    document: doc,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    StockDash: {
      esc: (s) => String(s ?? ""),
      state: { tab: "stocks", view: "NVDA", data: { stocks: [] }, stocks: [] },
      findStock: () => null,
      render() {},
      refreshOverviewDom() {},
      refreshStockQuoteDom() {}
    },
    StockDashHooks: {},
    StockKline: {
      load: async (stock, period) => {
        klineLoadCalls++;
        return {
          bars: [
            { d: "2026-12-30", o: 230, c: 232, h: 233, l: 229, v: 1000 },
            { d: "2026-12-31", o: 232, c: 235.5, h: 236, l: 231, v: 1200 }
          ],
          period
        };
      }
    },
    TextDecoder,
    AbortController,
    setTimeout,
    clearTimeout,
    URL,
    fetch: (url) => {
      fetchCalls.push(String(url));
      if (String(url).includes("quote.cnbc.com")) {
        return new Promise((res) => {
          resolveCnbc = () => res({ ok: true, status: 200, json: async () => cnbcPayload });
        });
      }
      if (String(url).includes("qt.gtimg.cn/q=usAAPL")) {
        return new Promise((res) => {
          resolveGt = () => res({ ok: true, status: 200, arrayBuffer: async () => gtPayload.buffer });
        });
      }
      const nvdaGt = new TextEncoder().encode(
        'v_usNVDA="200~英伟达~NVDA.OQ~148.00~145.00~146.00~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~2027-01-02 16:00:00~3.00~2.07~149~145~USD";'
      );
      return Promise.resolve({ ok: true, status: 200, arrayBuffer: async () => nvdaGt.buffer });
    }
  };
  win.window = win;
  win.self = win;
  const ctx = vm.createContext({ ...win, console, Date, Math, JSON, Object, Array, Number, String, Promise, RegExp, Error, Set, Map, isFinite, parseFloat, parseInt, encodeURIComponent, decodeURIComponent });
  vm.runInContext(lqSrc, ctx);
  vm.runInContext(searchSrc, ctx);

  // 1. 并发调用 ensure(["NVDA"]) 与 ensureExtended(["NVDA"]) 时，CNBC 请求去重为 1 次
  const pEnsure = win.StockLiveQuotes.refresh(["NVDA"]);
  const pExt = win.StockLiveQuotes.ensureExtended(["NVDA"], true);
  assert.equal(fetchCalls.filter((u) => u.includes("quote.cnbc.com")).length, 1, "concurrent CNBC requests for identical symbols should deduplicate to 1 fetch");
  resolveCnbc();
  await Promise.all([pEnsure, pExt]);
  assert.equal(win.StockLiveQuotes.getFresh("NVDA", 60000).price, 150.25, "NVDA should keep CNBC realTime price");

  // 2. search.js _fetchQuotes 并发去重 + TTL 复用 + 自动回填 StockLiveQuotes（且不覆盖已有 CNBC realTime）
  const pQ1 = win.StockDashHooks._fetchQuotes(["usAAPL", "usAAPL"]);
  const pQ2 = win.StockDashHooks._fetchQuotes(["usAAPL"]);
  assert.equal(fetchCalls.filter((u) => u.includes("qt.gtimg.cn/q=usAAPL")).length, 1, "concurrent search fetchQuotes for same batch should coalesce");
  resolveGt();
  const [r1, r2] = await Promise.all([pQ1, pQ2]);
  assert.equal(r1.usAAPL.price, 235.5);
  assert.equal(r2.usAAPL.price, 235.5);
  assert.equal(win.StockLiveQuotes.getFresh("AAPL", 60000).price, 235.5, "search.js fetchQuotes should seed StockLiveQuotes");

  // 再次在 TTL 内调用 _fetchQuotes 不发新网络请求
  const beforeCached = fetchCalls.length;
  const rCached = await win.StockDashHooks._fetchQuotes(["usAAPL"]);
  assert.equal(fetchCalls.length, beforeCached, "fresh search quote should be served from TTL cache without network fetch");
  assert.equal(rCached.usAAPL.price, 235.5);

  // seedFromTencent 不得覆盖更新的 CNBC realTime 报价
  const seeded = win.StockLiveQuotes.seedFromTencent({ usNVDA: { price: 140.0, prevClose: 145.0, pct: -3.45, change: -5.0, time: "2027-01-02 16:00:00", currency: "USD" } });
  assert.equal(seeded, 0, "seedFromTencent must not clobber fresh CNBC realTime quote");
  assert.equal(win.StockLiveQuotes.get("NVDA").price, 150.25);

  // 3. search.js _fetchKline 复用 window.StockKline.load，不重复发腾讯 K 线请求
  const bars = await win.StockDashHooks._fetchKline({ symbol: "AAPL", market: "US", ex: "NASDAQ", currency: "USD", name: "Apple" }, r1.usAAPL, "day");
  assert.equal(klineLoadCalls, 1, "search.js fetchKline should delegate to StockKline.load");
  assert.equal(bars.length, 2);
  assert.equal(fetchCalls.filter((u) => u.includes("ifzq.gtimg.cn")).length, 0, "should not make duplicate Tencent kline fetch when StockKline.load succeeds");
});

test("refresh.js + macro-refresh.js Direction 8: enforces fetch timeout, trips 401/5-fail circuit breakers in refresh.js, and emits cross-module refreshstate", async () => {
  const rfSrc = read("refresh.js");
  const mpSrc = read("macro-refresh.js");
  const timers = [];
  const dispatchedEvents = [];
  const storage = new Map();
  storage.set("stockdash_gh_pat_v1", "ghp_validtoken12345");
  storage.set("stockdash_refresh_track_v1", JSON.stringify({ id: 77777, scope: "quick", dispatchedAt: Date.now() }));

  let apiCalls = 0;
  const fakeBtn = {
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute() {},
    querySelector: () => ({ textContent: "" }),
    addEventListener() {}
  };
  const listeners = new Map();
  const doc = {
    hidden: false,
    documentElement: { classList: { add() {}, remove() {} } },
    body: { appendChild() {} },
    getElementById: (id) => (id === "refresh-open" ? fakeBtn : null),
    querySelector: () => null,
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatchEvent(ev) {
      dispatchedEvents.push(ev);
      (listeners.get(ev.type) || []).forEach((fn) => fn(ev));
    }
  };

  const win = {
    document: doc,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    CustomEvent: function (type, opts) { this.type = type; this.detail = opts && opts.detail; },
    AbortController,
    setTimeout: (fn, ms) => {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    setInterval: () => 1,
    clearInterval() {},
    fetch: (url) => {
      apiCalls++;
      if (String(url).includes("/runs?per_page=5")) {
        return Promise.resolve({ ok: true, status: 200, headers: { get: () => "50" }, text: async () => JSON.stringify({ workflow_runs: [] }) });
      }
      if (apiCalls === 2) {
        return Promise.resolve({ ok: true, status: 200, headers: { get: () => "49" }, text: async () => JSON.stringify({ id: 77777, status: "in_progress", created_at: new Date().toISOString() }) });
      }
      if (apiCalls === 3) {
        return Promise.resolve({ ok: true, status: 200, headers: { get: () => "48" }, text: async () => JSON.stringify({ jobs: [] }) });
      }
      // 下一轮 poll 返回 401 -> 必须立即熔断并退出 running，不再调度新 poll
      return Promise.resolve({ ok: false, status: 401, headers: { get: () => "0" }, text: async () => JSON.stringify({ message: "Bad credentials" }) });
    }
  };
  win.window = win;
  win.self = win;
  const ctx = vm.createContext({ ...win, console, Date, Math, JSON, Object, Array, Number, String, Promise, RegExp, Error, isFinite });
  vm.runInContext(rfSrc, ctx);
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(win.StockRefreshCenter.getState().phase, "running", "init should resume tracking active run 77777");
  const pollTimersBefore = timers.filter((t) => !t.cleared);
  assert.equal(pollTimersBefore.length, 1, "should have 1 active poll timer");

  // 触发下一轮轮询 -> 命中 401 熔断
  pollTimersBefore[0].cleared = true;
  pollTimersBefore[0].fn();
  await new Promise((r) => setTimeout(r, 25));
  const stAfter = win.StockRefreshCenter.getState();
  assert.equal(stAfter.phase, "idle", "refresh.js must trip circuit breaker and return to idle on 401");
  assert.ok(stAfter.notice && /401/.test(stAfter.notice.html), "notice should report 401 auth failure");
  assert.equal(timers.filter((t) => !t.cleared).length, 0, "no active poll timer should remain after 401 circuit breaker");
  assert.ok(dispatchedEvents.some((e) => e.type === "stockdash:refreshstate" && e.detail.source === "center"), "should emit stockdash:refreshstate event");

  // 验证 api() 超时熔断（AbortController）
  let aborted = false;
  win.fetch = (_u, init) => new Promise((_res, rej) => {
    if (init && init.signal) {
      init.signal.addEventListener("abort", () => { aborted = true; rej(new Error("aborted")); });
    }
  });
  // 使用真实短超时测试 macro-refresh.js _fetchWithTimeout 与 refresh.js _api
  const realTimerCtx = vm.createContext({
    window: {},
    self: {},
    document: { hidden: false, getElementById: () => null, addEventListener() {}, dispatchEvent() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    CustomEvent: function (type, opts) { this.type = type; this.detail = opts && opts.detail; },
    AbortController,
    setTimeout,
    clearTimeout,
    console, Date, Math, JSON, Object, Array, Number, String, Promise, RegExp, Error, isFinite,
    fetch: (_u, init) => new Promise((_res, rej) => {
      if (init && init.signal) {
        init.signal.addEventListener("abort", () => { aborted = true; rej(new Error("aborted")); });
      }
    })
  });
  realTimerCtx.window = realTimerCtx;
  realTimerCtx.self = realTimerCtx;
  vm.runInContext(mpSrc, realTimerCtx);
  await assert.rejects(() => realTimerCtx.StockMacroRefresh._fetchWithTimeout("https://api.github.com/slow", {}, 25), /超时|aborted/);
  assert.equal(aborted, true, "macro-refresh fetchWithTimeout should abort hung fetch");
});

test("sec.js Direction 8: loads sec_filings.json lazily only on SEC failure, computes annual/quarterly XBRL YoY & net margin, and renders SVG trend chart", async () => {
  const secSrc = read("sec.js");
  const jsonUrls = [];
  const box = {
    isConnected: true,
    innerHTML: "",
    getAttribute: (k) => (k === "data-sec-ticker" ? "NVDA" : null)
  };
  let failSecDirect = false;
  const docListeners = new Map();
  const win = {
    document: {
      querySelectorAll: (sel) => (sel === ".sec-module[data-sec-ticker]" ? [box] : []),
      addEventListener(ev, fn) {
        if (!docListeners.has(ev)) docListeners.set(ev, []);
        docListeners.get(ev).push(fn);
      }
    },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    StockDash: {
      esc: (s) => String(s ?? ""),
      state: { data: { updatedAt: "2027-01-01T00:00:00Z", stocks: [] } },
      fetchJson: async (url) => {
        jsonUrls.push(url);
        if (url === "data/sec_xbrl_core.json") {
          return {
            updatedAt: "2027-01-01T00:00:00Z",
            tickers: { NVDA: "0001045810" },
            ciks: {
              "0001045810": {
                n: "NVIDIA CORP",
                cur: "USD",
                tax: "us-gaap",
                q: [
                  ["2026-10-25", "Q3", 35000000000, 19250000000, 0.78, 17600000000, 38500000000, "10-Q", "2026-11-20", 0],
                  ["2026-07-26", "Q2", 30000000000, 16500000000, 0.67, 14500000000, 34800000000, "10-Q", "2026-08-28", 0],
                  ["2025-10-26", "Q3", 25000000000, 12500000000, 0.50, 11000000000, 29000000000, "10-Q", "2025-11-20", 0]
                ],
                a: [
                  ["2026-01-25", "FY", 130000000000, 72800000000, 2.94, 64000000000, 43000000000, "10-K", "2026-02-26", 0],
                  ["2025-01-26", "FY", 100000000000, -5000000000, -0.20, 48000000000, 26000000000, "10-K", "2025-02-21", 0]
                ]
              }
            }
          };
        }
        if (url === "data/sec_filings.json") {
          return { updatedAt: "2027-01-01T00:00:00Z", ciks: { "0001045810": { n: "NVIDIA CORP", f: [["10-Q", "2026-11-20", "2026-10-25", "0001045810-26-000100", "nvda.htm", "", "10-Q"]] } } };
        }
        throw new Error("unexpected " + url);
      }
    },
    StockDashHooks: {},
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: async () => {
      if (failSecDirect) throw new Error("sec blocked");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          name: "NVIDIA CORP",
          filings: {
            recent: {
              form: ["10-Q"],
              filingDate: ["2026-11-20"],
              reportDate: ["2026-10-25"],
              accessionNumber: ["0001045810-26-000100"],
              primaryDocument: ["nvda.htm"],
              items: [""],
              primaryDocDescription: ["10-Q"]
            }
          }
        })
      };
    }
  };
  win.window = win;
  win.self = win;
  const ctx = vm.createContext({ ...win, console, Date, Math, JSON, Object, Array, Number, String, Promise, RegExp, Error, isFinite, encodeURIComponent, parseInt });
  vm.runInContext(secSrc, ctx);

  // 1. 直连 SEC EDGAR 成功时，绝不提前下载 data/sec_filings.json
  win.StockDashHooks.afterRender({}, {});
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(!jsonUrls.includes("data/sec_filings.json"), "sec_filings.json must NOT be fetched when live SEC EDGAR succeeds");
  assert.match(box.innerHTML, /实时直连 SEC EDGAR/);

  // 2. XBRL 指标计算（季度同季同比、年度转盈保护与净利率）+ SVG 趋势图
  const qMetrics = Array.from(win.StockSecXbrl.computeXbrlMetrics([
    ["2026-10-25", "Q3", 35000000000, 19250000000],
    ["2026-07-26", "Q2", 30000000000, 16500000000],
    ["2025-10-26", "Q3", 25000000000, 12500000000]
  ], "q"));
  assert.equal(qMetrics[0].revYoY, 40.0, "Q3 YoY revenue growth should match same quarter prior year (+40.0%)");
  assert.equal(qMetrics[0].niYoY, 54.0, "Q3 YoY net income growth should be +54.0%");
  assert.equal(qMetrics[0].netMargin, 55.0, "Q3 net margin should be 55.0%");
  assert.equal(qMetrics[1].revYoY, null, "Q2 without prior-year Q2 should have null YoY");

  const aMetrics = Array.from(win.StockSecXbrl.computeXbrlMetrics([
    ["2026-01-25", "FY", 130000000000, 72800000000],
    ["2025-01-26", "FY", 100000000000, -5000000000]
  ], "a"));
  assert.equal(aMetrics[0].revYoY, 30.0);
  assert.equal(aMetrics[0].niTurn, "转盈", "negative prior-year NI turning positive should label 转盈 instead of misleading %");
  assert.equal(aMetrics[0].netMargin, 56.0);

  // 切换到 XBRL 视图验证 SVG 趋势图与同比/净利率列渲染
  (docListeners.get("click") || []).forEach((fn) => fn({
    target: {
      closest: (sel) => {
        if (sel === "[data-sec-filter],[data-sec-refresh]") return { hasAttribute: (a) => a === "data-sec-filter", getAttribute: () => "xbrl", closest: () => box };
        return null;
      }
    }
  }));
  assert.match(box.innerHTML, /sec-xbrl-svg/, "XBRL view should render inline SVG revenue/NI trend chart");
  assert.match(box.innerHTML, /\+40\.0%/, "XBRL view should show quarterly YoY revenue growth");
  assert.match(box.innerHTML, /转盈/, "XBRL view should show 转盈 badge when turning profitable");
  assert.match(box.innerHTML, /55\.0%/, "XBRL view should show net margin column");

  // 3. 当直连 SEC EDGAR 失败（刷新触发）时，才懒加载 data/sec_filings.json 兜底
  failSecDirect = true;
  (docListeners.get("click") || []).forEach((fn) => fn({
    target: {
      closest: (sel) => {
        if (sel === "[data-sec-filter],[data-sec-refresh]") return { hasAttribute: (a) => a === "data-sec-filter", getAttribute: () => "all", closest: () => box };
        return null;
      }
    }
  }));
  (docListeners.get("click") || []).forEach((fn) => fn({
    target: {
      closest: (sel) => {
        if (sel === "[data-sec-filter],[data-sec-refresh]") return { hasAttribute: () => false, getAttribute: () => "0001045810", closest: () => box };
        return null;
      }
    }
  }));
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(jsonUrls.includes("data/sec_filings.json"), "sec_filings.json should load lazily after direct SEC fetch fails");
  assert.match(box.innerHTML, /静态快照缓存/);
});

test("app.js Direction 3: parses Chinese money units with currency guard, computes 52W/target/PE-delta/FCF-yield insights, and renders upgraded moduleValuation", () => {
  const appSrc = read("app.js");
  const stubEl = () => ({
    innerHTML: "", hidden: false, style: {}, dataset: {}, value: "", textContent: "",
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {}, setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
    querySelector() { return null; }, querySelectorAll() { return []; }, appendChild() {}, focus() {}
  });
  const win = {
    document: {
      readyState: "loading",
      documentElement: stubEl(),
      body: stubEl(),
      getElementById: () => stubEl(),
      querySelector: () => stubEl(),
      querySelectorAll: () => [],
      createElement: () => stubEl(),
      addEventListener() {},
      dispatchEvent() {}
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { origin: "https://example.com", hash: "", href: "https://example.com/", protocol: "https:", hostname: "example.com" },
    navigator: {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    scrollTo() {},
    setTimeout: () => 1,
    clearTimeout() {},
    URL,
    CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
    StockLiveQuotes: {
      get: (tk) => (tk === "NVDA" ? { price: 150.0, pct: 2.5, prevClose: 146.34, time: "2027-01-02 15:00:00", currency: "USD", source: "cnbc", realTime: true } : null),
      getExtended: () => null,
      describe: () => ({ kind: "live" })
    }
  };
  win.window = win;
  win.self = win;
  const ctx = vm.createContext({ ...win, console, Date, Math, JSON, Object, Array, Number, String, Promise, RegExp, Error, isFinite, parseFloat, parseInt, encodeURIComponent, decodeURIComponent });
  vm.runInContext(appSrc, ctx);

  const SD = win.StockDash;
  // 1. parseZhMoney 货币单位解析与币种防错配
  assert.equal(SD.parseZhMoney("3.24 万亿美元", "USD"), 3.24e12);
  assert.equal(SD.parseZhMoney("1,487 亿美元", "USD"), 1.487e11);
  assert.equal(SD.parseZhMoney("−432 亿美元", "USD"), -4.32e10);
  assert.equal(SD.parseZhMoney("净负债 120 亿美元", "USD"), -1.2e10);
  assert.equal(SD.parseZhMoney("267.9 万韩元", "KRW"), 2679000);
  assert.equal(SD.parseZhMoney("792.61 万亿韩元", "KRW"), 792.61e12);
  assert.equal(SD.parseZhMoney("231.90 美元", "HKD"), null, "mismatched currency must return null");

  // 2. NVDA（含实时价 150 覆盖快照 134.85）估值指标计算与渲染
  const nvda = {
    ticker: "NVDA",
    name: "英伟达",
    currency: "USD",
    price: 134.85,
    lo52: 100,
    lo52Date: "2026-04-01",
    hi52: 200,
    hi52Date: "2026-11-15",
    marketCap: "3.00 万亿美元",
    valuation: {
      peTtm: 20.0,
      peFwd: 10.0,
      ocfTtm: "1,800 亿美元",
      fcfTtm: "1,500 亿美元",
      fcfStale: true,
      fcfAsOf: "2026-07-31",
      cash: "800 亿美元",
      debt: "400 亿美元",
      netCash: "净现金 400 亿美元",
      target: "180.00 美元",
      consensus: "买入（59 位分析师）",
      nextEarnings: "2027-02-24（预计）"
    }
  };
  const ins = SD.computeValuationInsights(nvda);
  assert.equal(ins.curPrice, 150.0, "should use fresh live quote price");
  assert.equal(ins.range52.posPct, 50, "150 in [100, 200] should be 50%");
  assert.equal(ins.range52.fromHiPct, -25, "150 vs 200 high should be -25%");
  assert.equal(ins.range52.fromLoPct, 50, "150 vs 100 low should be +50%");
  assert.equal(ins.target.upsidePct, 20, "180 target vs 150 live price should be +20%");
  assert.equal(ins.target.posPct, 80, "180 target in [100, 200] should sit at 80%");
  assert.equal(ins.pe.deltaPct, -50, "PE Fwd 10 vs TTM 20 should be -50%");
  assert.equal(ins.pe.impliedGrowthPct, 100, "PE TTM/Fwd - 1 should imply +100% earnings growth");
  assert.equal(ins.fcfYieldPct, 5, "150B FCF / 3000B mcap should be 5%");
  assert.equal(ins.cashDebtRatio, 2, "80B cash / 40B debt should be 2x");
  assert.ok(Math.abs(ins.netCashPct - 1.3333) < 0.01);

  const html = SD.moduleValuation(nvda);
  assert.match(html, /val-range-card/, "should render 52W range visual card");
  assert.match(html, /val-range-target/, "should render target marker inside 52W track");
  assert.match(html, /目标价空间 \+20\.00%/);
  assert.match(html, /FCF 收益率 5\.00%/);
  assert.match(html, /历史口径（截至 2026-07-31/);
  assert.match(html, /较 TTM −50\.00% · 隐含盈利 \+100\.00%/);
  assert.match(html, /现金 \/ 总债务 2\.00x/);

  // 3. 韩股 KRW 单位（万韩元 / 万亿韩元）正确计算目标价空间与 FCF 收益率
  const hynix = {
    ticker: "000660.KS",
    name: "SK 海力士",
    currency: "KRW",
    price: 1000000,
    lo52: 600000,
    hi52: 2600000,
    marketCap: "800 万亿韩元",
    valuation: { fcfTtm: "120 万亿韩元", target: "150 万韩元", netCash: "净负债 40 万亿韩元" }
  };
  const krIns = SD.computeValuationInsights(hynix);
  assert.equal(krIns.target.upsidePct, 50);
  assert.equal(krIns.fcfYieldPct, 15);
  assert.equal(krIns.netCashPct, -5, "净负债 should produce negative netCashPct");
});

test("earnings.js Direction 3: builds native CN/HK multi-period earnings cards with bank GM & HK CapEx guards, filters by period type, and opens Chinese F10 modal", async () => {
  const earnSrc = read("earnings.js");
  const docListeners = new Map();
  let createdModal = null;
  const makeModalEl = () => {
    const titleEl = { textContent: "" };
    const subEl = { textContent: "" };
    const bodyEl = { innerHTML: "", scrollTop: 0 };
    const closeEl = { focus() {} };
    const zhTabBtn = { textContent: "", hidden: false, attrs: { "data-earn-tab": "zh" }, getAttribute(k) { return this.attrs[k] || null; }, setAttribute(k, v) { this.attrs[k] = v; } };
    const enTabBtn = { textContent: "", hidden: false, attrs: { "data-earn-tab": "en" }, getAttribute(k) { return this.attrs[k] || null; }, setAttribute(k, v) { this.attrs[k] = v; } };
    return {
      className: "",
      hidden: true,
      innerHTML: "",
      querySelector(sel) {
        if (sel === ".em-company") return titleEl;
        if (sel === ".em-sub") return subEl;
        if (sel === ".em-body") return bodyEl;
        if (sel === ".em-close") return closeEl;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === "[data-earn-tab]") return [zhTabBtn, enTabBtn];
        return [];
      },
      _parts: { titleEl, subEl, bodyEl, zhTabBtn, enTabBtn }
    };
  };
  const box = {
    isConnected: true,
    innerHTML: "",
    attrs: { "data-earn-ticker": "0700.HK", "data-earn-market": "HK", "data-earn-name": "腾讯控股", "data-earn-dynamic": "1" },
    getAttribute(k) { return this.attrs[k] || null; }
  };
  let finCalls = 0;
  const hkEntry = {
    status: "ready",
    market: "HK",
    divInfo: { profile: "末期派 HK$5.30", fullProfile: "末期每股派息 5.30 港元", exDate: "2026-05-18" },
    periods: [
      {
        date: "2025-12-31", label: "2025年报", isAnnual: true, isFin: false,
        rev: 7517.66e8, revYoY: 13.9, ni: 2248.42e8, niYoY: 18.2,
        gm: 56.21, nm: 30.57, roe: 21.1, dta: 39.13, eps: 24.5,
        ocf: 3030.52e8, capex: 253.93e8, fcf: null, capexPartial: true, dpsHkd: 5.3, divRate: 1.51, cur: "CNY"
      },
      {
        date: "2025-06-30", label: "2025中报", isAnnual: false, isFin: false,
        rev: 3650e8, revYoY: 11.4, ni: 1080e8, niYoY: 15.0,
        gm: 55.4, nm: 29.6, roe: 10.4, dta: 40.1, eps: 11.8,
        ocf: 1450e8, capex: 120e8, fcf: 1330e8, capexPartial: false, dpsHkd: null, divRate: null, cur: "CNY"
      }
    ]
  };

  const win = {
    document: {
      documentElement: { classList: { add() {}, remove() {} } },
      body: { appendChild(el) { createdModal = el; } },
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === ".earn[data-earn-ticker]" ? [box] : []),
      createElement: () => makeModalEl(),
      addEventListener(ev, fn) {
        if (!docListeners.has(ev)) docListeners.set(ev, []);
        docListeners.get(ev).push(fn);
      }
    },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    StockDash: {
      esc: (s) => String(s ?? ""),
      fetchJson: async (url) => {
        if (url === "data/earnings_archive.json") return { companies: [] };
        throw new Error("unexpected " + url);
      }
    },
    StockDashHooks: {
      getOrLoadCnHkFin: async () => {
        finCalls++;
        return hkEntry;
      }
    },
    setTimeout,
    clearTimeout
  };
  win.window = win;
  win.self = win;
  const ctx = vm.createContext({ ...win, console, Date, Math, JSON, Object, Array, Number, String, Promise, RegExp, Error, isFinite, parseInt, encodeURIComponent });
  vm.runInContext(earnSrc, ctx);

  // 1. 港股页面自动加载并渲染多期原生业绩卡 + 官方披露易链接
  win.StockDashHooks.afterRender({}, {});
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(finCalls, 1, "should fetch CN/HK F10 once via shared StockDashHooks.getOrLoadCnHkFin");
  assert.match(box.innerHTML, /港股年报/, "should render HK annual earnings card");
  assert.match(box.innerHTML, /港股中报/, "should render HK interim earnings card");
  assert.match(box.innerHTML, /中文 · 东方财富 F10/);
  assert.match(box.innerHTML, /港交所披露易/, "should preserve official HKEX disclosure links underneath");

  // 2. 点击「年报」筛选仅保留年报卡，排除中报卡
  (docListeners.get("click") || []).forEach((fn) => fn({
    target: { closest: () => ({ hasAttribute: (a) => a === "data-earn-type", getAttribute: () => "annual" }) }
  }));
  assert.match(box.innerHTML, /2025年报/);
  assert.ok(!box.innerHTML.includes("2025中报"), "annual filter should hide interim HK card");

  // 3. 打开年报卡片详情弹窗：隐藏英文 Tab、展示东方财富 F10 徽章、HK CapEx 缺失说明与港交所直链（无 Google 翻译）
  const idMatch = /data-earn-open="([^"]+)"/.exec(box.innerHTML);
  assert.ok(idMatch, "rendered HK card should carry data-earn-open id");
  (docListeners.get("click") || []).forEach((fn) => fn({
    target: {
      closest: () => ({
        hasAttribute: (a) => a === "data-earn-open",
        getAttribute: (a) => (a === "data-earn-open" ? idMatch[1] : "0700.HK")
      })
    }
  }));
  assert.ok(createdModal && !createdModal.hidden, "detail modal should open for HK F10 report");
  assert.equal(createdModal._parts.enTabBtn.hidden, true, "English original tab must be hidden for native Chinese F10 reports");
  assert.match(createdModal._parts.bodyEl.innerHTML, /基于东方财富 F10 真实财报数据整理/);
  assert.match(createdModal._parts.bodyEl.innerHTML, /仅含无形\/其他，未单列固定资产/, "HK CapEx partial guard must be shown in modal");
  assert.match(createdModal._parts.bodyEl.innerHTML, /HK\$5\.300/, "HKD DPS should be shown in modal table");
  assert.ok(!createdModal._parts.bodyEl.innerHTML.includes("translate.google.com"), "native Chinese F10 modal must not render Google Translate link");

  // 4. A 股银行毛利率保护：buildCnHkReports 不输出银行毛利率，改展示净利率 + ROE
  const cnBankReps = Array.from(win.StockEarnings.buildCnHkReports("600036.SS", "招商银行", "CN", {
    periods: [{
      date: "2025-12-31", label: "2025年报", isAnnual: true, isFin: true,
      rev: 3375e8, revYoY: -0.5, ni: 1484e8, niYoY: 1.2,
      gm: 99.0, nm: 44.0, roe: 14.5, dta: 90.2, eps: 5.66, ocf: 2100e8, capex: 50e8, fcf: 2050e8, cur: "CNY"
    }]
  }));
  assert.equal(cnBankReps.length, 1);
  assert.equal(cnBankReps[0].formLabel, "A股年报");
  assert.ok(!cnBankReps[0].coreMetrics.some((c) => c.label === "毛利率"), "CN bank card must not display gross margin chip");
  assert.ok(cnBankReps[0].coreMetrics.some((c) => c.label === "净利率"), "CN bank card should fall back to net margin + ROE chip");
  assert.ok(!cnBankReps[0].detailZh.financialTable.some((r) => r.label.includes("毛利率")), "CN bank detail table must guard against gross margin");
});

test("app.js + today.js + sw.js P0 fixes: calendar-aligned compareChartSvg, financeChartSvg gap skip, valuation live guard/sync, today patchLiveDom, and sw.js Cache-First for ?v=", async () => {
  // 1. app.js: compareChartSvg 按真实日期对齐 + financeChartSvg 缺失 margin 不画 0% + computeValuationInsights 拦截 5x 异常实时价 + refreshStockQuoteDom 同步估值卡
  const appSrc = read("app.js");
  const valBodyEl = { innerHTML: "" };
  const stubEl = () => ({
    innerHTML: "", hidden: false, style: {}, dataset: {}, value: "", textContent: "",
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {}, setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
    querySelector() { return null; }, querySelectorAll() { return []; }, appendChild() {}, focus() {}
  });
  let mockLiveQuote = { price: 9999.0, pct: 500, prevClose: 150, time: "2027-01-02 15:00:00", currency: "USD", source: "cnbc", realTime: true };
  const nvdaStock = {
    ticker: "NVDA", name: "英伟达", currency: "USD", price: 150.0, lo52: 100, hi52: 200,
    marketCap: "3.00 万亿美元",
    valuation: { peTtm: 20, peFwd: 10, fcfTtm: "1,500 亿美元", target: "180.00 美元" }
  };
  const win = {
    document: {
      readyState: "loading",
      documentElement: stubEl(),
      body: stubEl(),
      getElementById: () => stubEl(),
      querySelector: (sel) => (sel === '[data-module="valuation"] .card-body' ? valBodyEl : stubEl()),
      querySelectorAll: () => [],
      createElement: () => stubEl(),
      addEventListener() {},
      dispatchEvent() {}
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { origin: "https://example.com", hash: "", href: "https://example.com/", protocol: "https:", hostname: "example.com" },
    navigator: {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    scrollTo() {},
    setTimeout: () => 1,
    clearTimeout() {},
    getComputedStyle: () => ({ getPropertyValue: () => "#333" }),
    URL,
    CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
    StockLiveQuotes: {
      get: (tk) => (tk === "NVDA" ? mockLiveQuote : null),
      getExtended: () => null,
      describe: () => ({ kind: "live" })
    }
  };
  win.window = win;
  win.self = win;
  const ctx = vm.createContext({ ...win, console, Date, Math, JSON, Object, Array, Number, String, Promise, RegExp, Error, isFinite, parseFloat, parseInt, encodeURIComponent, decodeURIComponent });
  vm.runInContext(appSrc, ctx);
  const SD = win.StockDash;

  // compareChartSvg: SPCX 从年中开始，起点 X 坐标必须落在图表后半段（> 350），而不是左边界 L=52
  const cmpSvg = SD.compareChartSvg([
    { name: "NVDA", pts: [{ d: "2026-01-01", v: 0 }, { d: "2026-12-31", v: 20 }] },
    { name: "SPCX", pts: [{ d: "2026-07-02", v: 0 }, { d: "2026-12-31", v: 10 }] }
  ]);
  const paths = [...cmpSvg.matchAll(/<path d="M([0-9.]+) /g)].map((m) => Number(m[1]));
  assert.equal(paths.length, 2);
  assert.equal(paths[0], 52, "full-year series starts at left margin L=52");
  assert.ok(paths[1] > 350 && paths[1] < 450, "mid-year SPCX start X (" + paths[1] + ") must align to mid-year on calendar axis");

  // financeChartSvg: 缺失 margin 的季度不画 0% 假圆点，只渲染有真实 margin 的 2 个圆点
  const finSvg = SD.financeChartSvg({
    quarters: [
      { label: "Q1", revenue: 10, margin: 50 },
      { label: "Q2", revenue: 12, margin: null },
      { label: "Q3", revenue: 15, margin: 55 }
    ]
  }, "rev");
  const dots = finSvg.match(/<circle /g) || [];
  assert.equal(dots.length, 2, "missing margin quarter must not draw synthetic 0% dot");

  // computeValuationInsights: 传入 5x 异常实时价 (9999 vs 150) 必须被 validateLiveQuote 拦截，回退快照价 150
  const insBad = SD.computeValuationInsights(nvdaStock);
  assert.equal(insBad.curPrice, 150.0, "abnormal 5x live price must be rejected by validateLiveQuote via two-arg withLiveQuote");

  // 正常实时价 (160) 生效且 refreshStockQuoteDom 同步局部刷新估值卡
  mockLiveQuote = { price: 160.0, pct: 6.67, prevClose: 150, time: "2027-01-02 15:05:00", currency: "USD", source: "cnbc", realTime: true };
  SD.state.tab = "stocks";
  SD.state.view = "NVDA";
  SD.state.stocks = [nvdaStock];
  SD.refreshStockQuoteDom();
  assert.match(valBodyEl.innerHTML, /当前分位 <b>60%<\/b>/, "refreshStockQuoteDom should patch valuation card with live price 160 (60% of 100-200)");

  // 2. today.js + livequote.js: tab === "today" 走 patchLiveDom()，不触发 SD.render()
  let todayRenderCalls = 0;
  let todayPatched = 0;
  const lqCtx = vm.createContext({
    window: {},
    self: {},
    document: { hidden: false },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    StockDash: { state: { tab: "today" }, render() { todayRenderCalls++; } },
    StockToday: { patchLiveDom() { todayPatched++; return true; } },
    TextDecoder,
    AbortController,
    setTimeout,
    clearTimeout,
    console, Date, Math, JSON, Object, Array, Number, String, Promise, RegExp, Error, isFinite, parseFloat, parseInt, encodeURIComponent,
    fetch: async () => ({
      ok: true, status: 200,
      arrayBuffer: async () => new TextEncoder().encode('v_hk00700="100~腾讯~00700~420.00~415.00~416.00~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~2027-01-02 16:00:00~5.00~1.20~0~0~0";').buffer
    })
  });
  lqCtx.window = lqCtx;
  lqCtx.self = lqCtx;
  vm.runInContext(read("livequote.js"), lqCtx);
  await lqCtx.StockLiveQuotes.refresh(["0700.HK"]);
  assert.equal(todayPatched, 1, "livequote.js must call StockToday.patchLiveDom() on today tab");
  assert.equal(todayRenderCalls, 0, "livequote.js must NOT call full SD.render() on today tab");

  // 3. sw.js: 版本化 ?v= 静态资源命中缓存时走 Cache-First（零网络请求）
  let swFetchHandler = null;
  let swNetCalls = 0;
  const cachedAsset = { ok: true, status: 200, type: "basic", body: "cached-js" };
  const swCtx = vm.createContext({
    self: {},
    location: { origin: "https://example.com" },
    URL,
    Response: function (b, init) { this.body = b; this.status = init && init.status; },
    setTimeout,
    clearTimeout,
    Promise,
    caches: {
      match: async (k) => (String(k && k.url ? k.url : k).includes("app.js?v=") ? cachedAsset : null),
      open: async () => ({ put: async () => {}, addAll: async () => {}, add: async () => {} }),
      keys: async () => [],
      delete: async () => true
    },
    fetch: async () => { swNetCalls++; return { ok: true, status: 200, type: "basic", clone: () => ({}) }; },
    addEventListener(ev, fn) { if (ev === "fetch") swFetchHandler = fn; }
  });
  swCtx.self = swCtx;
  vm.runInContext(read("sw.js"), swCtx);
  let responded = null;
  swFetchHandler({
    request: { method: "GET", url: "https://example.com/app.js?v=202701021430", mode: "no-cors" },
    respondWith(p) { responded = p; }
  });
  const swRes = await responded;
  assert.equal(swRes, cachedAsset, "versioned ?v= JS asset should be served directly from Cache-First");
  assert.equal(swNetCalls, 0, "Cache-First hit must not trigger a network request");
});






