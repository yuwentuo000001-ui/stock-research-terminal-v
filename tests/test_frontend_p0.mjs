import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

function readSrc(file) {
  return fs.readFileSync(path.join(ROOT, file), "utf8");
}

function makeStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(String(k), String(v)); },
    removeItem: (k) => { m.delete(k); },
    clear: () => { m.clear(); }
  };
}

function baseSandbox(extra = {}) {
  const listeners = {};
  const ls = makeStorage();
  const ss = makeStorage();
  const doc = {
    documentElement: { setAttribute() {}, getAttribute() { return "light"; } },
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    dispatchEvent() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getElementById() { return null; },
    createElement() { return { setAttribute() {}, appendChild() {}, style: {}, innerHTML: "" }; },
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

test("app.js parsePct rejects non-numeric strings like A5/Q1 and parses valid percentages", () => {
  const src = readSrc("app.js");
  const m = src.match(/function parsePct\(t\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(m, "should find parsePct in app.js");
  const parsePct = vm.runInNewContext(`(${m[0]})`);
  assert.equal(parsePct("+12.5%"), 12.5);
  assert.equal(parsePct("−3.2%"), -3.2);
  assert.equal(parsePct("-0.5%"), -0.5);
  assert.equal(parsePct("0%"), 0);
  assert.equal(parsePct("A5"), null);
  assert.equal(parsePct("Q1"), null);
  assert.equal(parsePct("~10%"), null);
  assert.equal(parsePct("—"), null);
  assert.equal(parsePct(""), null);
});

test("app.js render() safely returns when state.data is null", () => {
  const src = readSrc("app.js");
  assert.match(src, /function render\(\)\s*\{\s*if \(!state\.data\) return;/);
});

test("livequote.js deduplicates colliding HK keys without leaving alias undefined", async () => {
  let fetchCalls = 0;
  let renderCalls = 0;
  const fakePayload = new TextEncoder().encode(
    'v_hk00700="100~腾讯控股~00700~420.00~415.00~416.00~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~2026/12/29 16:08:00~5.00~1.20~0~0~0";'
  );
  const { ctx, win } = baseSandbox({
    window: {
      StockDash: {
        state: { tab: "overview" },
        render() { renderCalls++; }
      }
    },
    globals: {
      fetch: async () => {
        fetchCalls++;
        return { ok: true, status: 200, arrayBuffer: async () => fakePayload.buffer };
      }
    }
  });
  vm.runInContext(readSrc("livequote.js"), ctx);
  await win.StockLiveQuotes.refresh(["0700.HK", "700.HK", "00700.HK"]);
  assert.equal(fetchCalls, 1);
  assert.equal(win.StockLiveQuotes.get("0700.HK")?.price, 420);
  assert.equal(win.StockLiveQuotes.get("700.HK")?.price, 420);
  assert.equal(win.StockLiveQuotes.get("00700.HK")?.price, 420);
  // 二次 ensure 不应因 alias 为 undefined 触发再次请求
  win.StockLiveQuotes.ensure(["0700.HK", "700.HK", "00700.HK"]);
  assert.equal(fetchCalls, 1);
  assert.equal(renderCalls, 1);
});

test("portfolio.js normTicker normalizes HK codes and rejects invalid characters", () => {
  const src = readSrc("portfolio.js");
  const m = src.match(/function normTicker\(t\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(m, "should find normTicker in portfolio.js");
  const normTicker = vm.runInNewContext(`(${m[0]})`);
  assert.equal(normTicker("700.hk"), "0700.HK");
  assert.equal(normTicker("00700.HK"), "0700.HK");
  assert.equal(normTicker("00001.HK"), "0001.HK");
  assert.equal(normTicker("41500.HK"), "41500.HK");
  assert.equal(normTicker("nvda"), "NVDA");
  assert.equal(normTicker('BAD"TICKER'), "");
  assert.equal(normTicker("A,B"), "");
});

test("sec.js embedded snapshot fallback does not throw when sec_filings.json fails (snap === null)", async () => {
  const box = {
    isConnected: true,
    innerHTML: "",
    getAttribute(k) { return k === "data-sec-ticker" ? "SPCX" : null; }
  };
  const { ctx, win } = baseSandbox({
    window: {
      StockDash: {
        esc: (s) => String(s ?? ""),
        state: {
          data: {
            updatedAt: "2026-12-29T12:00:00Z",
            stocks: [{
              ticker: "SPCX",
              secFilings: {
                cik: "0001181412",
                name: "SPACE EXPLORATION TECHNOLOGIES CORP",
                filings: [["10-Q", "2026-11-10", "2026-09-30", "0001181412-26-000010", "spcx-10q.htm", "", "10-Q"]]
              }
            }]
          }
        },
        fetchJson: async (url) => {
          if (url === "data/sec_filings.json") throw new Error("offline");
          return { tickers: { SPCX: "0001181412" }, ciks: { "0001181412": { n: "SpaceX", q: [], a: [] } } };
        }
      },
      StockDashHooks: {}
    },
    document: {
      querySelectorAll: (sel) => (sel === ".sec-module[data-sec-ticker]" ? [box] : [])
    },
    globals: {
      fetch: async () => { throw new Error("network down"); }
    }
  });
  vm.runInContext(readSrc("sec.js"), ctx);
  win.StockDashHooks.afterRender({}, {});
  // 等待所有微任务完成
  await new Promise((r) => setTimeout(r, 30));
  assert.match(box.innerHTML, /SpaceX/);
  assert.match(box.innerHTML, /静态快照缓存/);
  assert.match(box.innerHTML, /2026-12-29/);
  assert.match(box.innerHTML, /10-Q/);
});

test("sw.js install fails when core shell fails, but succeeds when optional extra asset fails", async () => {
  async function runInstall(failSet) {
    let installPromise = null;
    let skipped = false;
    const added = [];
    const cacheObj = {
      addAll: async (urls) => {
        for (const u of urls) {
          if (failSet.has(u)) throw new Error("fail " + u);
        }
        added.push(...urls);
      },
      add: async (u) => {
        if (failSet.has(u)) throw new Error("fail " + u);
        added.push(u);
      }
    };
    const { ctx } = baseSandbox({
      window: {
        addEventListener(ev, fn) {
          if (ev === "install") {
            fn({ waitUntil(p) { installPromise = p; } });
          }
        },
        skipWaiting: async () => { skipped = true; },
        clients: { claim: async () => {} }
      },
      globals: {
        caches: {
          open: async () => cacheObj,
          keys: async () => [],
          delete: async () => true
        }
      }
    });
    vm.runInContext(readSrc("sw.js"), ctx);
    await installPromise;
    return { added, skipped };
  }

  // 核心壳失败必须 reject，避免空壳顶掉旧版 SW
  await assert.rejects(() => runInstall(new Set(["./index.html"])));

  // 非核心资源单个失败时，核心壳与其他资源仍正常缓存
  const res = await runInstall(new Set(["./icons/icon-512.png"]));
  assert.equal(res.skipped, true);
  assert.ok(res.added.includes("./index.html"));
  assert.ok(!res.added.includes("./icons/icon-512.png"));
});

test("macro-calendar.js reload() invalidates StockDash JSON cache and forces refetch", async () => {
  const invalidated = [];
  const fetchOpts = [];
  const { ctx, win } = baseSandbox({
    window: {
      StockDash: {
        state: { tab: "calendar", data: { stocks: [] } },
        invalidateJsonCache(p) { invalidated.push(p); },
        fetchJson: async (p, opts) => {
          fetchOpts.push({ p, opts });
          return p === "data/stocks.json" ? { stocks: [] } : { updatedAt: "2026-12-30T00:00:00Z", meetings: [], releases: [] };
        }
      },
      StockDashHooks: {}
    }
  });
  vm.runInContext(readSrc("macro-calendar.js"), ctx);
  await win.StockMacroCalendar.reload();
  for (const p of ["data/fomc.json", "data/nfp.json", "data/cpi.json", "data/pce.json", "data/stocks.json"]) {
    assert.ok(invalidated.includes(p), `should invalidate ${p}`);
  }
  assert.ok(fetchOpts.every((x) => x.opts && x.opts.force === true), "all reload fetches should pass force: true");
});

test("today.js SEC_KEY_FORMS includes 10-KT and 10-QT and refresh() invalidates macro caches", () => {
  const src = readSrc("today.js");
  assert.match(src, /SEC_KEY_FORMS\s*=\s*\{[^}]*"10-KT":\s*1[^}]*"10-QT":\s*1/);
  const invalidated = [];
  const { ctx, win } = baseSandbox({
    window: {
      StockDash: {
        esc: (s) => String(s ?? ""),
        state: { tab: "overview", data: { stocks: [] }, stocks: [] },
        invalidateJsonCache(p) { invalidated.push(p); },
        fetchJson: async () => ({ ciks: {} })
      },
      StockDashHooks: {}
    },
    globals: {
      fetch: async () => ({ ok: true, json: async () => ({}) })
    }
  });
  vm.runInContext(readSrc("today.js"), ctx);
  win.StockToday.refresh();
  for (const p of ["data/sec_filings.json", "data/stocks.json", "data/fomc.json", "data/nfp.json", "data/cpi.json", "data/pce.json"]) {
    assert.ok(invalidated.includes(p), `today.refresh should invalidate ${p}`);
  }
});

test("macro-refresh.js stops polling on 401 and renders dismiss button while running", async () => {
  const box = {
    innerHTML: "",
    getAttribute(k) { return k === "data-scope" ? "cpi" : null; }
  };
  const timers = [];
  let apiCalls = 0;
  const ls = makeStorage();
  ls.setItem("stockdash_gh_pat_v1", "ghp_testtoken12345");
  ls.setItem("stockdash_macro_partial_v1", JSON.stringify({
    scope: "cpi",
    runId: 99999,
    dispatchedAt: Date.now()
  }));

  const { ctx } = baseSandbox({
    window: {
      localStorage: ls,
      setTimeout: (fn, ms) => {
        const id = timers.length + 1;
        timers.push({ id, fn, ms, cleared: false });
        return id;
      },
      clearTimeout: (id) => {
        const t = timers.find((x) => x.id === id);
        if (t) t.cleared = true;
      }
    },
    document: {
      getElementById: (id) => (id === "macro-partial" ? box : null)
    },
    globals: {
      fetch: async () => {
        apiCalls++;
        if (apiCalls === 1) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => "50" },
            text: async () => JSON.stringify({ id: 99999, status: "in_progress", html_url: "https://github.com/a/b/actions/runs/99999" })
          };
        }
        if (apiCalls === 2) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => "49" },
            text: async () => JSON.stringify({ jobs: [] })
          };
        }
        return {
          ok: false,
          status: 401,
          headers: { get: () => "0" },
          text: async () => JSON.stringify({ message: "Bad credentials" })
        };
      }
    }
  });
  vm.runInContext(readSrc("macro-refresh.js"), ctx);
  await new Promise((r) => setTimeout(r, 20));
  assert.match(box.innerHTML, /data-mp="dismiss"/, "running progress block should include cancel button");
  assert.equal(timers.length, 1, "should schedule one poll timer");

  // 触发下一轮轮询，收到 401 后必须中止轮询并进入 error 态
  timers[0].fn();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(timers.length, 1, "must not schedule another poll after 401");
  assert.match(box.innerHTML, /data-phase="error"/);
  assert.match(box.innerHTML, /401/);
});
