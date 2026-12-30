import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

function readSrc(file) {
  return fs.readFileSync(path.join(ROOT, file), "utf8");
}

function makeStorage(opts = {}) {
  const m = new Map();
  let failSet = !!opts.failSet;
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => {
      if (failSet) throw new Error("QuotaExceededError");
      m.set(String(k), String(v));
    },
    removeItem: (k) => {
      if (failSet) throw new Error("QuotaExceededError");
      m.delete(k);
    },
    clear: () => { m.clear(); },
    setFail: (v) => { failSet = !!v; }
  };
}

function baseSandbox(extra = {}) {
  const listeners = {};
  const ls = extra.ls || makeStorage();
  const ss = extra.ss || makeStorage();
  const doc = {
    documentElement: { setAttribute() {}, getAttribute() { return "light"; }, classList: { add() {}, remove() {} } },
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    dispatchEvent() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getElementById() { return null; },
    createElement() { return { setAttribute() {}, appendChild() {}, style: {}, innerHTML: "", classList: { add() {}, remove() {} } }; },
    hidden: false,
    body: { appendChild() {}, classList: { add() {}, remove() {} } },
    head: { appendChild() {} },
    ...extra.document
  };
  const win = {
    document: doc,
    localStorage: ls,
    sessionStorage: ss,
    location: { origin: "https://example.com", hash: "", href: "https://example.com/" },
    navigator: {},
    addEventListener() {},
    scrollTo() {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    TextDecoder,
    AbortController,
    URL,
    ...extra.window
  };
  win.window = win;
  win.self = win;
  const ctx = vm.createContext({
    ...win,
    console,
    Date,
    Math,
    JSON,
    Promise,
    RegExp,
    Error,
    Array,
    Object,
    String,
    Number,
    Boolean,
    parseFloat,
    parseInt,
    isFinite,
    isNaN,
    encodeURIComponent,
    decodeURIComponent,
    Intl,
    ...extra.globals
  });
  return { ctx, win, doc, ls, ss, listeners };
}

test("styles.css has .mk-kr, readable .btn-primary:hover color, and mobile .td-cfg-grid after base rule", () => {
  const css = readSrc("styles.css");
  assert.match(css, /\.mk-kr\s*\{/);
  assert.match(css, /\.btn-primary:hover\s*\{[^}]*color\s*:/);
  const baseIdx = css.indexOf(".td-cfg-grid {");
  assert.ok(baseIdx > 0, "base .td-cfg-grid rule should exist");
  const mobileIdx = css.indexOf(".td-cfg-grid", baseIdx + 1);
  assert.ok(mobileIdx > baseIdx, "mobile @media .td-cfg-grid override must appear after base rule");
});

test("app.js parseHash uppercases stock tickers and stat() escapes cls", () => {
  const src = readSrc("app.js");
  assert.match(src, /if \(parts\[2\]\) o\.stock = parts\[2\]\.trim\(\)\.toUpperCase\(\);/);
  assert.match(src, /function stat\(label, value, detail, cls\)\s*\{[\s\S]*?esc\(cls \|\| ""\)/);
  assert.match(src, /StockKline\.unmount/);
});

test("portfolio.js rejects overflow, rolls back remove/clearAll on storage failure, and prevents dual-counter currency mixing", () => {
  const ls = makeStorage();
  const { ctx, win } = baseSandbox({
    ls,
    window: {
      StockDash: {
        state: {
          stocks: [{ ticker: "0700.HK", name: "腾讯控股", currency: "HKD", price: 420, dayPct: 1.0 }],
          data: { fxRates: { USDHKD: 7.8, USDCNY: 7.2, USDKRW: 1350 } }
        },
        baseStockMap: () => ({}),
        overviewMetricOf: (s) => ({ price: s.price, currency: s.currency, dayPct: s.dayPct }),
        withLiveQuote: (s, m) => m,
        render() {},
        esc: (x) => String(x == null ? "" : x),
        isNum: (v) => typeof v === "number" && isFinite(v)
      },
      StockDashHooks: {
        getHeldQuote: (tk) => (tk === "80700.HK" ? { loading: false, price: 380, currency: "CNY", pct: 0.5 } : { loading: false, price: null })
      }
    }
  });
  vm.runInContext(readSrc("portfolio.js"), ctx);
  const P = win.StockPortfolio;

  // 溢出持仓应被拒绝
  assert.equal(P.set("NVDA", { shares: 1e308, avgCost: 100, currency: "USD" }), false);

  // 正常写入 1 笔
  assert.equal(P.set("0700.HK", { shares: 100, avgCost: 350, currency: "HKD" }), true);
  assert.ok(P.get("0700.HK"));

  // 存储失败时 remove 与 clearAll 必须回滚内存状态
  ls.setFail(true);
  assert.equal(P.remove("0700.HK"), false);
  assert.ok(P.get("0700.HK"), "remove() must rollback on localStorage failure");
  assert.equal(P.clearAll(), false);
  assert.ok(P.get("0700.HK"), "clearAll() must rollback on localStorage failure");
  ls.setFail(false);

  // 双柜台币种不一致（持仓成本 HKD，但实时价返回 CNY）不应混算
  assert.equal(P.set("80700.HK", { shares: 10, avgCost: 400, currency: "HKD" }), true);
  const groups = P.computeGroups();
  const allRows = groups.flatMap((g) => g.items || []);
  const row = allRows.find((r) => r.ticker === "80700.HK");
  assert.ok(row, "row for 80700.HK should exist");
  assert.equal(row.price, null, "mismatched CNY live quote must not be mixed with HKD cost basis");
});

test("livequote.js normalizes HK slash date to hyphen and refresh() chains after in-flight request", async () => {
  let fetchCount = 0;
  let resolveFirst;
  const firstPayload = new TextEncoder().encode(
    'v_hk00700="100~腾讯控股~00700~420.00~415.00~416.00~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~2026/12/29 16:08:00~5.00~1.20~0~0~0";'
  );
  const secondPayload = new TextEncoder().encode(
    'v_hk00700="100~腾讯控股~00700~425.00~415.00~416.00~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~2026/12/29 16:10:00~10.00~2.41~0~0~0";'
  );
  const { ctx, win } = baseSandbox({
    window: {
      StockDash: { state: { tab: "overview" }, render() {} }
    },
    globals: {
      fetch: () => {
        fetchCount++;
        if (fetchCount === 1) {
          return new Promise((res) => {
            resolveFirst = () => res({ ok: true, status: 200, arrayBuffer: async () => firstPayload.buffer });
          });
        }
        return Promise.resolve({ ok: true, status: 200, arrayBuffer: async () => secondPayload.buffer });
      }
    }
  });
  vm.runInContext(readSrc("livequote.js"), ctx);

  const p1 = win.StockLiveQuotes.ensure(["0700.HK"]);
  // 在 p1 尚未完成时触发 refresh()，应排队在 p1 后再发一次请求而不是直接复用旧请求
  const p2 = win.StockLiveQuotes.refresh(["0700.HK"]);
  resolveFirst();
  await p1;
  await p2;

  assert.equal(fetchCount, 2, "refresh() should chain a fresh fetch after in-flight ensure()");
  const q = win.StockLiveQuotes.get("0700.HK");
  assert.equal(q.price, 425);
  assert.equal(q.time, "2026-12-29 16:10:00");
});

test("refresh.js declares trackSeq and runs cleanly in strict mode without ReferenceError", () => {
  const src = readSrc("refresh.js");
  assert.match(src, /var pollTimer = null, tickTimer = null, busy = false, trackSeq = 0;/);
  const fakeBtn = { addEventListener() {}, classList: { toggle() {}, add() {}, remove() {} }, setAttribute() {}, querySelector() { return null; } };
  const { ctx } = baseSandbox({
    document: {
      getElementById: (id) => (id === "refresh-open" ? fakeBtn : null)
    },
    globals: {
      fetch: () => Promise.resolve({ ok: true, status: 200, text: async () => "{}", headers: { get: () => "50" } })
    }
  });
  assert.doesNotThrow(() => vm.runInContext(src, ctx));
});

test("search.js returns null for unsupported KR/OTHER Tencent keys and guards fetchKline", () => {
  const src = readSrc("search.js");
  const mGt = src.match(/function gtSymbol\(meta\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(mGt, "gtSymbol should exist in search.js");
  const inferMarketFromSym = (s) => (/\.HK$/i.test(s) ? "HK" : /\.(SS|SZ|BJ)$/i.test(s) ? "CN" : /\.K[SQ]$/i.test(s) ? "KR" : "US");
  const gtSymbol = vm.runInNewContext(`(function(inferMarketFromSym){ return ${mGt[0]}; })`)(inferMarketFromSym);
  assert.equal(gtSymbol({ symbol: "000660.KS", market: "KR" }), null);
  assert.equal(gtSymbol({ symbol: "7203.T", market: "OTHER" }), null);
  assert.equal(gtSymbol({ symbol: "0700.HK", market: "HK" }), "hk00700");
  assert.equal(gtSymbol({ symbol: "NVDA", market: "US" }), "usNVDA");
});

test("fomc.js whitelists actionKey, formats cross-month meetings, and avoids NaN countdown", () => {
  const src = readSrc("fomc.js");
  assert.match(src, /function actionKey\(m\)/);
  assert.match(src, /if \(!isFinite\(d\)\) return "待定";/);
  assert.match(src, /Number\(sm\) \+ "\/" \+ sd \+ "–" \+ Number\(em\) \+ "\/" \+ ed/);
});

test("today.js sortByTime satisfies strict weak ordering (returns 0 on tie)", () => {
  const src = readSrc("today.js");
  const m = src.match(/function sortByTime\(a, b\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(m, "sortByTime should exist in today.js");
  const sortByTime = vm.runInNewContext(`(${m[0]})`);
  const a = { id: "ev1", beijingDate: "2026-12-30", beijingTime: "20:30" };
  const b = { id: "ev1", beijingDate: "2026-12-30", beijingTime: "20:30" };
  const c = { id: "ev2", beijingDate: "2026-12-30", beijingTime: "20:30" };
  assert.equal(sortByTime(a, b), 0);
  assert.equal(sortByTime(a, c), -1);
  assert.equal(sortByTime(c, a), 1);
});

test("screener.js computes CIK-dedup counts and strips XSL prefix from url10k", () => {
  const src = readSrc("screener.js");
  assert.match(src, /store\.dedupCounts = dc;/);
  assert.match(src, /var docName = String\(docs\[pickIdx\] \|\| ""\)\.split\("\/"\)\.pop\(\);/);
  assert.match(src, /if \(scComposing \|\| e\.isComposing\) return;/);
});

test("sec.js chains StockDashHooks.moduleHtml instead of overwriting prior hooks", () => {
  const src = readSrc("sec.js");
  assert.match(src, /var prevModule = H\.moduleHtml;\s*H\.moduleHtml = function/);
});
