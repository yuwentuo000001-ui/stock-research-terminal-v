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

