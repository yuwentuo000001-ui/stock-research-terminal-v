/* 交互 K 线（原生绘制，零遮挡）。供 app.js 追踪股票与 search.js 搜索股票共用。
 *
 * 布局：顶部独立读数栏（HTML，位于图表之外）→ 工具条（日K/周K、区间）→ 价格区 → 分隔带（成交量标题）→ 成交量区 → 日期轴。
 * 任何图例、读数、标签都不绘制在 K 线之上。
 * 交互：鼠标悬停/拖动、手指横向拖动或按住约 120ms 后逐根吸附；每切换一根 K 线触发一次轻微震动（支持的浏览器）与视觉吸附反馈。
 * 数据：美股/港股来自腾讯证券公开 K 线（HTTPS，允许跨域）；追踪股票在接口不可用时回退到 data/stocks.json 中每日更新的日 K（ohlcv）。
 */
(function () {
  "use strict";

  var cache = {};      // key -> Promise<bars>
  var pref = { period: "day", range: "6M" };
  try {
    var saved = JSON.parse(localStorage.getItem("stockdash.klinePref") || "null");
    if (saved && (saved.period === "day" || saved.period === "week")) pref.period = saved.period;
    if (saved && ["1M", "3M", "6M", "1Y"].indexOf(saved.range) >= 0) pref.range = saved.range;
  } catch (e) {}
  function savePref() { try { localStorage.setItem("stockdash.klinePref", JSON.stringify(pref)); } catch (e) {} }

  function esc(s) {
    return String(s === null || s === undefined ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function isNum(v) { return typeof v === "number" && isFinite(v); }
  function cssVar(n) { return getComputedStyle(document.documentElement).getPropertyValue(n).trim(); }
  function prefix(cur) { return cur === "HKD" ? "HK$" : cur === "KRW" ? "₩" : cur === "CNY" ? "¥" : "$"; }
  function fmtP(v, cur) {
    if (!isNum(v)) return "—";
    if (cur === "KRW") return "₩" + Math.round(v).toLocaleString("en-US");
    return prefix(cur) + v.toFixed(v < 1 ? 3 : 2);
  }
  function fmtAxis(v, cur) {
    if (cur === "KRW") return v >= 10000 ? (v / 10000).toFixed(v >= 1e6 ? 0 : 1) + "万" : String(Math.round(v));
    if (Math.abs(v) >= 1000) return v.toFixed(0);
    if (Math.abs(v) >= 100) return v.toFixed(1);
    return v.toFixed(2);
  }
  function fmtPct(v) {
    if (!isNum(v)) return "—";
    return (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(2) + "%";
  }
  function fmtChg(v, cur) {
    if (!isNum(v)) return "";
    var a = cur === "KRW" ? Math.round(Math.abs(v)).toLocaleString("en-US") : Math.abs(v).toFixed(2);
    return (v > 0 ? "+" : v < 0 ? "−" : "") + a;
  }
  function cls(v) { return !isNum(v) || v === 0 ? "" : v > 0 ? "up" : "down"; }
  function fmtOhlc(v, cur) {
    if (cur === "KRW" && isNum(v) && Math.abs(v) >= 10000) return (v / 10000).toFixed(1) + "万";
    return fmtP(v, cur);
  }
  function fmtPlain(v, cur) {
    if (!isNum(v)) return "—";
    if (cur === "KRW") return Math.round(v).toLocaleString("en-US");
    return v.toFixed(v < 1 ? 3 : 2);
  }
  function fmtVol(v) {
    if (!isNum(v) || v <= 0) return "—";
    if (v >= 1e8) return (v / 1e8).toFixed(2) + " 亿";
    if (v >= 1e4) return (v / 1e4).toFixed(1) + " 万";
    return String(Math.round(v));
  }
  function fmtVolAxis(v) {
    if (v >= 1e8) return (v / 1e8).toFixed(1) + "亿";
    if (v >= 1e4) return (v / 1e4).toFixed(0) + "万";
    return String(Math.round(v));
  }
  function fmtD(d) { var p = String(d).split("-"); return p.length === 3 ? p[0] + "/" + p[1] + "/" + p[2] : d; }

  // ------------------------------------------------------------ data
  function normalizeBars(rows) {
    var out = [];
    (rows || []).forEach(function (b) {
      var bar;
      if (Array.isArray(b)) bar = { d: String(b[0]), o: +b[1], h: +b[2], l: +b[3], c: +b[4], v: +b[5] };
      else bar = { d: String(b.d), o: +b.o, h: +b.h, l: +b.l, c: +b.c, v: +b.v };
      if (!isFinite(bar.c) || bar.c <= 0) return;
      if (!isFinite(bar.o) || bar.o <= 0) bar.o = bar.c;
      if (!isFinite(bar.h) || bar.h <= 0) bar.h = Math.max(bar.o, bar.c);
      if (!isFinite(bar.l) || bar.l <= 0) bar.l = Math.min(bar.o, bar.c);
      bar.h = Math.max(bar.h, bar.o, bar.c);
      bar.l = Math.min(bar.l, bar.o, bar.c);
      if (!isFinite(bar.v)) bar.v = 0;
      out.push(bar);
    });
    return out;
  }

  function weeklyFromDaily(daily) {
    var out = [], cur = null, key = null;
    daily.forEach(function (b) {
      var dt = new Date(b.d + "T00:00:00Z");
      var day = (dt.getUTCDay() + 6) % 7;
      var monday = new Date(dt.getTime() - day * 86400000).toISOString().slice(0, 10);
      if (monday !== key) {
        if (cur) out.push(cur);
        key = monday;
        cur = { d: b.d, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v };
      } else {
        cur.d = b.d; cur.h = Math.max(cur.h, b.h); cur.l = Math.min(cur.l, b.l); cur.c = b.c; cur.v += b.v;
      }
    });
    if (cur) out.push(cur);
    return out;
  }

  function fetchJson(url) {
    return fetch(url).then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); });
  }
  function tencentBars(url, period) {
    return fetchJson(url).then(function (d) {
      var data = d && d.data && typeof d.data === "object" ? d.data[Object.keys(d.data)[0]] : null;
      if (!data) throw new Error("无 K 线数据");
      var arr = data["qfq" + period] || data[period] || data.qfqday || data.day;
      var bars = normalizeBars((arr || []).map(function (b) { return [b[0], b[1], b[3], b[4], b[2], b[5]]; }));
      if (bars.length < 2) throw new Error("无 K 线数据");
      return bars;
    });
  }
  function usSuffixFromQuote(sym) {
    return fetch("https://qt.gtimg.cn/q=us" + sym).then(function (r) { return r.arrayBuffer(); }).then(function (b) {
      var t = new TextDecoder("gbk").decode(b);
      var m = /="([^"]*)"/.exec(t);
      if (!m) return null;
      var f = m[1].split("~");
      return f[2] && /\./.test(f[2]) ? f[2] : null;
    }).catch(function () { return null; });
  }

  // src: { market: "US"|"HK"|"KR", symbol, ex, suffix, local: {daily: [[d,o,h,l,c,v]...], weekly:[{d,c}]} }
  function gtKey(src) {
    if (src.market === "HK") {
      var c = String(src.symbol).replace(/\.HK$/i, "");
      while (c.length < 5) c = "0" + c;
      return "hk" + c;
    }
    return String(src.symbol).toUpperCase();
  }

  function remote(src, period) {
    var n = period === "day" ? 320 : 170;
    if (src.market === "HK") {
      var key = gtKey(src);
      return tencentBars("https://web.ifzq.gtimg.cn/appstock/app/hkfqkline/get?param=" + key + "," + period + ",,," + n + ",qfq", period);
    }
    var sym = String(src.symbol).toUpperCase();
    function withSuffix(suf) {
      return tencentBars("https://web.ifzq.gtimg.cn/appstock/app/usfqkline/get?param=us" + suf + "," + period + ",,," + n + ",qfq", period);
    }
    var guess = sym.replace(/-/g, ".") + (src.ex === "NYSE" ? ".N" : src.ex === "AMEX" ? ".AM" : ".OQ");
    return usSuffixFromQuote(sym).then(function (suf) {
      return withSuffix(suf || guess).catch(function (e) {
        if (suf && suf !== guess) return withSuffix(guess);
        throw e;
      });
    });
  }

  function localBars(src, period) {
    var loc = src.local || {};
    var daily = normalizeBars(loc.daily || []);
    if (daily.length >= 2) return period === "week" ? weeklyFromDaily(daily) : daily;
    if (period === "week" && loc.weekly && loc.weekly.length >= 2) {
      // 只有周收盘价：用前一周收盘作为开盘，绘制简化 K 线
      var w = loc.weekly, out = [];
      for (var i = 0; i < w.length; i++) {
        var c = +w[i].c, o = i > 0 ? +w[i - 1].c : c;
        out.push({ d: w[i].d, o: o, h: Math.max(o, c), l: Math.min(o, c), c: c, v: 0, closeOnly: true });
      }
      return out;
    }
    return [];
  }

  function load(src, period) {
    var ck = src.market + ":" + gtKey(src) + "|" + period;
    if (cache[ck]) return cache[ck];
    var p;
    if (src.market === "KR") {
      var lb = localBars(src, period);
      p = lb.length >= 2 ? Promise.resolve({ bars: lb, source: "local" }) : Promise.reject(new Error("暂无本地 K 线数据"));
    } else {
      p = remote(src, period).then(function (bars) { return { bars: bars, source: "tencent" }; }).catch(function (e) {
        var l = localBars(src, period);
        if (l.length >= 2) return { bars: l, source: "local" };
        // 周 K 接口失败时用日 K 合成
        if (period === "week") {
          return load(src, "day").then(function (r) { return { bars: weeklyFromDaily(r.bars), source: r.source }; });
        }
        throw e;
      });
    }
    cache[ck] = p;
    p.catch(function () { delete cache[ck]; });
    return p;
  }

  // ------------------------------------------------------------ component
  function segHtml(kind, value, opts) {
    return '<div class="seg kx-seg" role="group">' + opts.map(function (o) {
      return '<button type="button" data-kx-' + kind + '="' + o[0] + '" aria-pressed="' + (o[0] === value) + '">' + o[1] + "</button>";
    }).join("") + "</div>";
  }

  function mount(host, src) {
    if (!host) return;
    var cur = src.currency || "USD";
    var st = { all: [], view: [], source: "", active: -1, pinned: false, seq: 0, geom: null };
    host.classList.add("kx");
    host.innerHTML =
      '<div class="kx-readout" id="kx-readout" aria-live="polite"><div class="kx-loading muted small">正在加载 K 线…</div></div>' +
      '<div class="kx-tools">' +
        segHtml("period", pref.period, [["day", "日K"], ["week", "周K"]]) +
        segHtml("range", pref.range, [["1M", "1月"], ["3M", "3月"], ["6M", "6月"], ["1Y", "1年"]]) +
        '<span class="kx-ma muted"><i class="kx-ma5"></i>MA5 <i class="kx-ma20"></i>MA20</span>' +
      "</div>" +
      '<div class="kx-plot" id="kx-plot"><div class="kx-placeholder muted small">正在加载 K 线…</div></div>' +
      '<div class="kx-foot muted" id="kx-foot"></div>';

    var readout = host.querySelector("#kx-readout");
    var plot = host.querySelector("#kx-plot");
    var foot = host.querySelector("#kx-foot");

    host.querySelector(".kx-tools").addEventListener("click", function (e) {
      var b = e.target.closest("button");
      if (!b) return;
      if (b.hasAttribute("data-kx-period")) pref.period = b.getAttribute("data-kx-period");
      else if (b.hasAttribute("data-kx-range")) pref.range = b.getAttribute("data-kx-range");
      else return;
      savePref();
      host.querySelectorAll("[data-kx-period]").forEach(function (x) { x.setAttribute("aria-pressed", String(x.getAttribute("data-kx-period") === pref.period)); });
      host.querySelectorAll("[data-kx-range]").forEach(function (x) { x.setAttribute("aria-pressed", String(x.getAttribute("data-kx-range") === pref.range)); });
      st.active = -1; st.pinned = false;
      reload();
    });

    function count() {
      var wk = pref.period === "week";
      if (pref.range === "1M") return wk ? 12 : 22;
      if (pref.range === "3M") return wk ? 14 : 64;
      if (pref.range === "6M") return wk ? 27 : 128;
      return wk ? 53 : 252;
    }

    function reload() {
      var seq = ++st.seq;
      if (!st.all.length) plot.innerHTML = '<div class="kx-placeholder muted small">正在加载 K 线…</div>';
      load(src, pref.period).then(function (r) {
        if (seq !== st.seq || !host.isConnected) return;
        st.all = r.bars; st.source = r.source;
        st.view = st.all.slice(Math.max(0, st.all.length - count()));
        st.offset = st.all.length - st.view.length;
        foot.textContent = (r.source === "tencent" ? "K 线数据：腾讯证券公开行情（前复权）" : "K 线数据：每日更新的本地数据（Yahoo Finance）") +
          "。左右拖动或按住图表可逐根查看；上下滑动仍可滚动页面。行情可能有延迟，仅供参考。";
        draw();
        showReadout(st.pinned && st.active >= 0 ? st.active : -1);
      }).catch(function (e) {
        if (seq !== st.seq || !host.isConnected) return;
        readout.innerHTML = '<div class="muted small">K 线数据暂不可用</div>';
        plot.innerHTML = '<div class="tv-fallback">K 线数据加载失败（' + esc(e.message) + "）。请检查网络后刷新页面" + (src.tvUrl ? '，或 <a href="' + esc(src.tvUrl) + '" target="_blank" rel="noopener noreferrer">在 TradingView 网站查看</a>' : "") + "。</div>";
      });
    }

    function ma(period, gi) {
      if (gi + 1 < period) return null;
      var s = 0;
      for (var k = gi - period + 1; k <= gi; k++) s += st.all[k].c;
      return s / period;
    }

    function niceStep(span, n) {
      var raw = span / n, mag = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / mag;
      return (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * mag;
    }

    function draw() {
      var bars = st.view;
      if (bars.length < 2) { plot.innerHTML = '<p class="muted">暂无 K 线数据</p>'; return; }
      var W = Math.max(240, Math.floor(plot.clientWidth || host.clientWidth || 320));
      var H = W < 520 ? 360 : 430;
      var axisW = W < 400 ? 58 : 64;
      var Lp = 4, Rp = W - axisW;
      var pw = Rp - Lp;
      var dateH = 22;
      var priceTop = 0, priceH = Math.round((H - dateH) * 0.74);
      var stripTop = priceTop + priceH, stripH = 18;
      var volTop = stripTop + stripH, volBot = H - dateH;
      var volH = volBot - volTop;
      var padT = priceH * 0.12, padB = priceH * 0.10;

      var lo = Infinity, hi = -Infinity;
      bars.forEach(function (b, i) {
        lo = Math.min(lo, b.l); hi = Math.max(hi, b.h);
        [ma(5, st.offset + i), ma(20, st.offset + i)].forEach(function (m) { if (m !== null) { lo = Math.min(lo, m); hi = Math.max(hi, m); } });
      });
      if (!(hi > lo)) { hi = lo * 1.02 + 0.01; lo = lo * 0.98; }
      var span = hi - lo;
      var innerH = priceH - padT - padB;
      var yLo = lo - span * padB / innerH, yHi = hi + span * padT / innerH;
      function y(v) { return priceTop + (1 - (v - yLo) / (yHi - yLo)) * priceH; }
      var step = pw / bars.length;
      var bw = Math.max(1, Math.min(14, step * 0.66));
      function x(i) { return Lp + step * (i + 0.5); }
      var vmax = 0;
      bars.forEach(function (b) { vmax = Math.max(vmax, b.v || 0); });

      var grid = cssVar("--border"), txt = cssVar("--text-3"), txt2 = cssVar("--text-2");
      var up = cssVar("--up"), down = cssVar("--down"), accent = cssVar("--accent");
      var ma5c = cssVar("--c2"), ma20c = cssVar("--c4");
      var surf = cssVar("--surface");

      var s = '<svg class="kx-svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="' + esc(src.name || src.symbol) + ' 交互 K 线">';
      // price grid + right axis ticks
      var tickStep = niceStep(yHi - yLo, 4);
      var t0 = Math.ceil(yLo / tickStep) * tickStep;
      for (var tv = t0; tv <= yHi + 1e-9; tv += tickStep) {
        var yy = y(tv);
        if (yy < priceTop + 6 || yy > priceTop + priceH - 4) continue;
        s += '<line x1="' + Lp + '" x2="' + Rp + '" y1="' + yy.toFixed(1) + '" y2="' + yy.toFixed(1) + '" stroke="' + grid + '" stroke-dasharray="2 3"/>';
        s += '<text class="kx-ytick" data-y="' + yy.toFixed(1) + '" x="' + (Rp + 6) + '" y="' + (yy + 3.5).toFixed(1) + '" font-size="10.5" fill="' + txt + '">' + esc(fmtAxis(tv, cur)) + "</text>";
      }
      // candles + volume
      bars.forEach(function (b, i) {
        var rising = b.c >= b.o, col = rising ? up : down;
        var cx = x(i);
        s += '<line x1="' + cx.toFixed(1) + '" x2="' + cx.toFixed(1) + '" y1="' + y(b.h).toFixed(1) + '" y2="' + y(b.l).toFixed(1) + '" stroke="' + col + '" stroke-width="1"/>';
        var top = y(Math.max(b.o, b.c)), bh = Math.max(1, Math.abs(y(b.o) - y(b.c)));
        s += '<rect class="kx-candle" x="' + (cx - bw / 2).toFixed(1) + '" y="' + top.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + bh.toFixed(1) + '" fill="' + (rising && !b.closeOnly ? surf : col) + '" stroke="' + col + '" stroke-width="1"/>';
        if (vmax > 0 && b.v > 0) {
          var vh = Math.max(0.5, b.v / vmax * (volH - 3));
          s += '<rect x="' + (cx - bw / 2).toFixed(1) + '" y="' + (volBot - vh).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + vh.toFixed(1) + '" fill="' + col + '" opacity="0.5"/>';
        }
      });
      // MA lines
      [[5, ma5c], [20, ma20c]].forEach(function (m) {
        var d = "", started = false;
        bars.forEach(function (b, i) {
          var v = ma(m[0], st.offset + i);
          if (v === null) return;
          d += (started ? "L" : "M") + x(i).toFixed(1) + " " + y(v).toFixed(1);
          started = true;
        });
        if (d) s += '<path d="' + d + '" fill="none" stroke="' + m[1] + '" stroke-width="1.2" opacity="0.9"/>';
      });
      // separator strip: volume header (outside price pane and volume pane)
      s += '<line x1="0" x2="' + W + '" y1="' + (stripTop + 0.5) + '" y2="' + (stripTop + 0.5) + '" stroke="' + grid + '"/>';
      s += '<text x="' + Lp + '" y="' + (stripTop + 13) + '" font-size="10.5" fill="' + txt2 + '">成交量</text>';
      if (vmax > 0) s += '<text x="' + (Rp + 6) + '" y="' + (stripTop + 13) + '" font-size="10" fill="' + txt + '">最大 ' + esc(fmtVolAxis(vmax)) + "</text>";
      s += '<line x1="0" x2="' + W + '" y1="' + (volBot + 0.5) + '" y2="' + (volBot + 0.5) + '" stroke="' + grid + '"/>';
      // axis separator
      s += '<line x1="' + (Rp + 0.5) + '" x2="' + (Rp + 0.5) + '" y1="0" y2="' + volBot + '" stroke="' + grid + '"/>';
      // date axis
      var labels = Math.max(2, Math.min(6, Math.floor(pw / 64)));
      var lastX = -Infinity;
      for (var k = 0; k < labels; k++) {
        var i = Math.round(k * (bars.length - 1) / (labels - 1));
        var lx = x(i), txtL = pref.range === "1Y" || pref.period === "week" ? bars[i].d.slice(2, 7).replace("-", "/") : bars[i].d.slice(5).replace("-", "/");
        if (pref.range === "1Y" && pref.period === "day") txtL = bars[i].d.slice(2, 7).replace("-", "/");
        var anchor = k === 0 ? "start" : k === labels - 1 ? "end" : "middle";
        var tx = k === 0 ? Math.max(Lp, lx - bw) : k === labels - 1 ? Math.min(Rp, lx + bw) : lx;
        var approxW = txtL.length * 6.2;
        var left = anchor === "start" ? tx : anchor === "end" ? tx - approxW : tx - approxW / 2;
        if (left < lastX + 8) continue;
        lastX = left + approxW;
        s += '<text x="' + tx.toFixed(1) + '" y="' + (H - 6) + '" text-anchor="' + anchor + '" font-size="10.5" fill="' + txt + '">' + esc(txtL) + "</text>";
      }
      // active layer
      s += '<g class="kx-active" style="display:none">' +
        '<rect class="kx-band" y="' + priceTop + '" height="' + (volBot - priceTop) + '" fill="' + accent + '" opacity="0.10"/>' +
        '<line class="kx-vx" y1="' + priceTop + '" y2="' + volBot + '" stroke="' + txt2 + '" stroke-width="1" stroke-dasharray="3 3"/>' +
        '<line class="kx-hy" x1="' + Lp + '" x2="' + Rp + '" stroke="' + accent + '" stroke-width="1" stroke-dasharray="4 3"/>' +
        '<circle class="kx-ring" r="7" fill="none" stroke="' + accent + '" stroke-width="2"/>' +
        '<circle class="kx-dot" r="3" fill="' + accent + '"/>' +
        '<g class="kx-badge"><rect x="' + (Rp + 2) + '" width="' + (axisW - 4) + '" height="18" rx="4" fill="' + accent + '"/><text x="' + (Rp + axisW / 2) + '" text-anchor="middle" font-size="11" font-weight="700" fill="#fff"></text></g>' +
        '<g class="kx-dbadge"><rect y="' + (volBot + 2) + '" height="18" rx="4" fill="' + accent + '"/><text y="' + (volBot + 15) + '" text-anchor="middle" font-size="10.5" font-weight="600" fill="#fff"></text></g>' +
        "</g>";
      s += "</svg>";
      plot.innerHTML = s;
      st.geom = { W: W, H: H, Lp: Lp, Rp: Rp, step: step, x: x, y: y, priceTop: priceTop, priceH: priceH, axisW: axisW, volBot: volBot };
      bindPlot(plot.querySelector("svg"));
      if (st.active >= 0) paintActive(st.active);
    }

    function prevClose(i) {
      var gi = st.offset + i;
      if (gi > 0) return st.all[gi - 1].c;
      return st.view[i].o;
    }

    function paintActive(i) {
      var g = st.geom, svg = plot.querySelector("svg");
      if (!g || !svg) return;
      var layer = svg.querySelector(".kx-active");
      if (i < 0 || i >= st.view.length) { layer.style.display = "none"; svg.querySelectorAll(".kx-ytick").forEach(function (tk) { tk.style.visibility = ""; }); return; }
      var b = st.view[i], cx = g.x(i), cy = g.y(b.c);
      layer.style.display = "";
      var band = layer.querySelector(".kx-band");
      var bwid = Math.max(g.step, 3);
      band.setAttribute("x", (cx - bwid / 2).toFixed(1)); band.setAttribute("width", bwid.toFixed(1));
      var vx = layer.querySelector(".kx-vx"); vx.setAttribute("x1", cx.toFixed(1)); vx.setAttribute("x2", cx.toFixed(1));
      var hy = layer.querySelector(".kx-hy"); hy.setAttribute("y1", cy.toFixed(1)); hy.setAttribute("y2", cy.toFixed(1));
      [".kx-ring", ".kx-dot"].forEach(function (sel) { var c = layer.querySelector(sel); c.setAttribute("cx", cx.toFixed(1)); c.setAttribute("cy", cy.toFixed(1)); });
      var badge = layer.querySelector(".kx-badge");
      var by = Math.max(g.priceTop, Math.min(g.priceTop + g.priceH - 18, cy - 9));
      svg.querySelectorAll(".kx-ytick").forEach(function (tk) {
        var ty = +tk.getAttribute("data-y");
        tk.style.visibility = (ty + 4 > by - 2 && ty - 9 < by + 20) ? "hidden" : "";
      });
      badge.querySelector("rect").setAttribute("y", by.toFixed(1));
      var bt = badge.querySelector("text");
      bt.setAttribute("y", (by + 13).toFixed(1));
      bt.textContent = cur === "KRW" ? (b.c / 10000).toFixed(1) + "万" : b.c.toFixed(b.c < 1 ? 3 : 2);
      var db = layer.querySelector(".kx-dbadge"), dl = fmtD(b.d), dw = dl.length * 6.4 + 12;
      var dx = Math.max(0, Math.min(g.Rp - dw, cx - dw / 2));
      db.querySelector("rect").setAttribute("x", dx.toFixed(1)); db.querySelector("rect").setAttribute("width", dw.toFixed(1));
      var dt = db.querySelector("text"); dt.setAttribute("x", (dx + dw / 2).toFixed(1)); dt.textContent = dl;
      var ring = layer.querySelector(".kx-ring");
      ring.classList.remove("kx-snap"); void ring.getBoundingClientRect(); ring.classList.add("kx-snap");
    }

    function showReadout(i, active) {
      var bars = st.view;
      if (bars.length < 1) return;
      var idx = i >= 0 ? i : bars.length - 1;
      var b = bars[idx], pc = prevClose(idx);
      var chg = b.c - pc, pct = pc ? (b.c / pc - 1) * 100 : null;
      var per = pref.period === "week" ? "周" : "日";
      readout.classList.toggle("is-active", !!active);
      readout.setAttribute("data-idx", String(idx));
      readout.setAttribute("data-date", b.d);
      readout.innerHTML =
        '<div class="kx-r1">' +
          '<span class="kx-tag' + (active ? " on" : "") + '">' + (active ? "拖动定位中" : "最新") + "</span>" +
          '<span class="kx-date">' + esc(fmtD(b.d)) + (pref.period === "week" ? " 当周" : "") + "</span>" +
          '<span class="kx-close" data-close="' + b.c + '">' + esc(fmtP(b.c, cur)) + "</span>" +
          '<span class="kx-chg ' + cls(chg) + '">' + esc(fmtChg(chg, cur)) + " (" + esc(fmtPct(pct)) + ")</span>" +
        "</div>" +
        '<div class="kx-r2">' +
          "<span><i>开</i>" + esc(fmtPlain(b.o, cur)) + "</span>" +
          "<span><i>高</i>" + esc(fmtPlain(b.h, cur)) + "</span>" +
          "<span><i>低</i>" + esc(fmtPlain(b.l, cur)) + "</span>" +
          "<span><i>量</i>" + esc(b.v ? fmtVol(b.v) : "—") + "</span>" +
        "</div>" +
        '<div class="kx-r3 muted">' + (active ? "当前" + per + "涨跌相对上一" + per + "收盘价" : "显示最新一根 K 线 · 在图表上左右拖动可查看历史") + "</div>";
    }

    function haptic() {
      try { if (navigator.vibrate) navigator.vibrate(6); } catch (e) {}
    }

    function setActive(i, fromUser) {
      i = Math.max(0, Math.min(st.view.length - 1, i));
      var changed = i !== st.active;
      st.active = i;
      paintActive(i);
      showReadout(i, true);
      if (changed && fromUser) {
        haptic();
        readout.classList.remove("kx-pulse"); void readout.offsetWidth; readout.classList.add("kx-pulse");
      }
    }
    function clearActive() {
      st.active = -1; st.pinned = false;
      paintActive(-1);
      showReadout(-1, false);
    }

    function idxAt(svg, clientX) {
      var g = st.geom, rect = svg.getBoundingClientRect();
      var sx = (clientX - rect.left) * (g.W / rect.width);
      return Math.floor((sx - g.Lp) / g.step);
    }

    function bindPlot(svg) {
      if (!svg) return;
      var mouseDown = false;
      svg.addEventListener("mousemove", function (e) { setActive(idxAt(svg, e.clientX), true); });
      svg.addEventListener("mousedown", function (e) { mouseDown = true; setActive(idxAt(svg, e.clientX), true); });
      svg.addEventListener("mouseup", function () { mouseDown = false; st.pinned = true; });
      svg.addEventListener("mouseleave", function () { mouseDown = false; if (!st.pinned) clearActive(); });
      svg.addEventListener("dblclick", function () { clearActive(); });

      var ts = null;
      svg.addEventListener("touchstart", function (e) {
        if (!e.touches || e.touches.length !== 1) { ts = null; return; }
        var t = e.touches[0];
        ts = { x: t.clientX, y: t.clientY, mode: "undecided", timer: null };
        ts.timer = setTimeout(function () {
          if (ts && ts.mode === "undecided") { ts.mode = "scrub"; setActive(idxAt(svg, ts.x), true); }
        }, 120);
      }, { passive: true });
      svg.addEventListener("touchmove", function (e) {
        if (!ts || !e.touches || !e.touches.length) return;
        var t = e.touches[0], dx = t.clientX - ts.x, dy = t.clientY - ts.y;
        if (ts.mode === "undecided") {
          if (Math.abs(dx) > 6 && Math.abs(dx) >= Math.abs(dy)) { ts.mode = "scrub"; clearTimeout(ts.timer); }
          else if (Math.abs(dy) > 6 && Math.abs(dy) > Math.abs(dx)) { ts.mode = "scroll"; clearTimeout(ts.timer); return; }
          else return;
        }
        if (ts.mode === "scrub") {
          if (e.cancelable) e.preventDefault();
          setActive(idxAt(svg, t.clientX), true);
        }
      }, { passive: false });
      function end(e) {
        if (!ts) return;
        clearTimeout(ts.timer);
        if (ts.mode === "undecided" && e && e.changedTouches && e.changedTouches[0]) {
          // 轻点：定位到点按的那根 K 线
          setActive(idxAt(svg, e.changedTouches[0].clientX), true);
          ts.mode = "scrub";
        }
        if (ts.mode === "scrub") st.pinned = true;
        ts = null;
      }
      svg.addEventListener("touchend", end);
      svg.addEventListener("touchcancel", function () { if (ts) clearTimeout(ts.timer); ts = null; });
    }

    var ro = null;
    if (window.ResizeObserver) {
      var lastW = 0;
      ro = new ResizeObserver(function () {
        var w = Math.floor(plot.clientWidth);
        if (st.view.length >= 2 && w && Math.abs(w - lastW) > 1) { lastW = w; draw(); }
      });
      ro.observe(plot);
    }
    reload();
  }

  window.StockKline = { mount: mount, load: load, pref: pref };
})();
