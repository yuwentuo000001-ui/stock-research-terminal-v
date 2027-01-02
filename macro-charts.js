/* 宏观数据可视化与分析引擎：
 *  1. FOMC 利率阶梯图 / NFP 非农柱线双轴图 / CPI 与 PCE 通胀趋势图（原生 SVG，交互悬停读数 + 点击定位卡片）
 *  2. FOMC 声明词级 Redline Diff（段落相似度对齐 + LCS 词级增删高亮）
 *  3. 「宏观全景」子 Tab（4 大核心状态卡 + 利率/通胀/就业同屏联动总图 + FOMC 声明变动速览 + 政策矩阵表）
 */
(function () {
  "use strict";

  var SD = window.StockDash || {};
  var H = window.StockDashHooks = window.StockDashHooks || {};

  function esc(s) {
    if (SD && typeof SD.esc === "function") return SD.esc(s);
    return String(s === null || s === undefined ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function isNum(v) { return typeof v === "number" && isFinite(v); }
  function sign(v) { return v > 0 ? "+" : v < 0 ? "−" : ""; }
  function fmtPct(v, dec, signed) {
    if (!isNum(v)) return "—";
    var d = dec === undefined ? 1 : dec;
    var p = signed ? sign(v) : (v < 0 ? "−" : "");
    return p + Math.abs(v).toFixed(d) + "%";
  }
  function fmtK(v) {
    if (!isNum(v)) return "—";
    var r = Math.round(v * 10) / 10;
    return sign(r) + (Math.abs(r) % 1 ? Math.abs(r).toFixed(1) : String(Math.abs(r))) + "K";
  }
  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function ymKey(y, m) {
    if (!isNum(Number(y)) || !isNum(Number(m))) return "";
    return String(y) + "-" + pad2(Number(m));
  }
  function shortYm(ym) {
    var p = String(ym || "").split("-");
    if (p.length !== 2) return String(ym || "");
    return p[0].slice(2) + "/" + Number(p[1]);
  }
  function zhYm(ym) {
    var p = String(ym || "").split("-");
    if (p.length !== 2) return String(ym || "");
    return p[0] + "年" + Number(p[1]) + "月";
  }

  function fetchJson(path, force) {
    if (SD && typeof SD.fetchJson === "function") {
      return SD.fetchJson(path, force ? { force: true } : undefined);
    }
    var u = force ? path + (path.indexOf("?") >= 0 ? "&" : "?") + "_r=" + Date.now() : path;
    return fetch(u, { cache: force ? "reload" : "no-cache" }).then(function (r) {
      if (!r.ok) throw new Error(path + " HTTP " + r.status);
      return r.json();
    });
  }

  // =========================================================================
  // 1. 数据提取（纯函数，易于单测）
  // =========================================================================
  function extractFomcSeries(meetings) {
    if (!Array.isArray(meetings)) return [];
    return meetings.filter(function (m) {
      return m && m.status === "held" && isNum(m.targetLow) && isNum(m.targetHigh);
    }).slice().sort(function (a, b) {
      return String(a.decisionDate || "").localeCompare(String(b.decisionDate || ""));
    }).map(function (m) {
      var mid = (m.targetLow + m.targetHigh) / 2;
      var dd = String(m.decisionDate || "");
      return {
        id: m.id,
        date: dd,
        ym: dd.slice(0, 7),
        label: dd.length >= 7 ? dd.slice(2, 7).replace("-", "/") : dd,
        usDateText: m.usDateText || dd,
        low: m.targetLow,
        high: m.targetHigh,
        mid: mid,
        range: m.targetRange || (m.targetLow.toFixed(2) + "%–" + m.targetHigh.toFixed(2) + "%"),
        action: m.action || "hold",
        changeBp: isNum(m.changeBp) ? m.changeBp : 0,
        sep: !!m.sep,
        vote: m.vote && m.vote.text ? m.vote.text : "—"
      };
    });
  }

  function extractNfpSeries(releases, mode) {
    if (!Array.isArray(releases)) return [];
    var useRev = mode === "revised";
    return releases.filter(function (r) {
      return r && r.status === "released";
    }).slice().sort(function (a, b) {
      var ka = ymKey(a.refYear, a.refMonth) || String(a.releaseDate || "");
      var kb = ymKey(b.refYear, b.refMonth) || String(b.releaseDate || "");
      return ka.localeCompare(kb);
    }).map(function (r) {
      var ym = ymKey(r.refYear, r.refMonth);
      var initK = isNum(r.payrollChangeK) ? r.payrollChangeK : null;
      var revK = isNum(r.payrollChangeRevisedK) ? r.payrollChangeRevisedK : initK;
      var valK = useRev ? revK : initK;
      var al = r.apiLatest || {};
      var ur = useRev && isNum(al.unemploymentRate) ? al.unemploymentRate : (isNum(r.unemploymentRate) ? r.unemploymentRate : null);
      var aheYoy = useRev && isNum(al.aheYoyPct) ? al.aheYoyPct : (isNum(r.aheYoyPct) ? r.aheYoyPct : null);
      return {
        id: r.id,
        ym: ym,
        label: ym ? shortYm(ym) : (r.refLabel || r.id),
        refLabel: r.refLabel || zhYm(ym),
        releaseDate: r.releaseDate || "",
        payroll: valK,
        payrollInit: initK,
        payrollRev: isNum(r.payrollChangeRevisedK) ? r.payrollChangeRevisedK : null,
        unemployment: ur,
        aheYoy: aheYoy
      };
    });
  }

  function extractCpiSeries(releases, mode) {
    if (!Array.isArray(releases)) return [];
    var isMom = mode === "mom";
    return releases.filter(function (r) {
      return r && r.status === "released";
    }).slice().sort(function (a, b) {
      var ka = ymKey(a.refYear, a.refMonth) || String(a.releaseDate || "");
      var kb = ymKey(b.refYear, b.refMonth) || String(b.releaseDate || "");
      return ka.localeCompare(kb);
    }).map(function (r) {
      var ym = ymKey(r.refYear, r.refMonth);
      return {
        id: r.id,
        ym: ym,
        label: ym ? shortYm(ym) : (r.refLabel || r.id),
        refLabel: r.refLabel || zhYm(ym),
        releaseDate: r.releaseDate || "",
        headline: isMom ? (isNum(r.headlineMom) ? r.headlineMom : null) : (isNum(r.headlineYoy) ? r.headlineYoy : null),
        core: isMom ? (isNum(r.coreMom) ? r.coreMom : null) : (isNum(r.coreYoy) ? r.coreYoy : null),
        headlineYoy: isNum(r.headlineYoy) ? r.headlineYoy : null,
        coreYoy: isNum(r.coreYoy) ? r.coreYoy : null,
        headlineMom: isNum(r.headlineMom) ? r.headlineMom : null,
        coreMom: isNum(r.coreMom) ? r.coreMom : null
      };
    });
  }

  function extractPceSeries(releases, mode) {
    if (!Array.isArray(releases)) return [];
    var isMom = mode === "mom";
    var byYm = {};
    releases.forEach(function (r) {
      if (!r || r.status !== "released") return;
      var ms = Array.isArray(r.months) && r.months.length ? r.months : null;
      if (ms) {
        ms.forEach(function (mo) {
          if (!mo) return;
          var ym = ymKey(mo.refYear, mo.refMonth);
          if (!ym) return;
          var lat = mo.latest || mo.initial || {};
          byYm[ym] = {
            id: r.id,
            ym: ym,
            label: shortYm(ym),
            refLabel: mo.refLabel || zhYm(ym),
            releaseDate: r.releaseDate || "",
            headline: isMom ? (isNum(lat.headlineMom) ? lat.headlineMom : null) : (isNum(lat.headlineYoy) ? lat.headlineYoy : null),
            core: isMom ? (isNum(lat.coreMom) ? lat.coreMom : null) : (isNum(lat.coreYoy) ? lat.coreYoy : null),
            headlineYoy: isNum(lat.headlineYoy) ? lat.headlineYoy : null,
            coreYoy: isNum(lat.coreYoy) ? lat.coreYoy : null,
            headlineMom: isNum(lat.headlineMom) ? lat.headlineMom : null,
            coreMom: isNum(lat.coreMom) ? lat.coreMom : null
          };
        });
      } else {
        var ym = ymKey(r.refYear, r.refMonth);
        if (!ym) return;
        byYm[ym] = {
          id: r.id,
          ym: ym,
          label: shortYm(ym),
          refLabel: r.refLabel || zhYm(ym),
          releaseDate: r.releaseDate || "",
          headline: isMom ? (isNum(r.headlineMom) ? r.headlineMom : null) : (isNum(r.headlineYoy) ? r.headlineYoy : null),
          core: isMom ? (isNum(r.coreMom) ? r.coreMom : null) : (isNum(r.coreYoy) ? r.coreYoy : null),
          headlineYoy: isNum(r.headlineYoy) ? r.headlineYoy : null,
          coreYoy: isNum(r.coreYoy) ? r.coreYoy : null,
          headlineMom: isNum(r.headlineMom) ? r.headlineMom : null,
          coreMom: isNum(r.coreMom) ? r.coreMom : null
        };
      }
    });
    return Object.keys(byYm).sort().map(function (k) { return byYm[k]; });
  }

  function buildMacroMatrix(fomcData, nfpData, cpiData, pceData) {
    var fomc = extractFomcSeries(fomcData && fomcData.meetings);
    var nfp = extractNfpSeries(nfpData && nfpData.releases, "initial");
    var cpi = extractCpiSeries(cpiData && cpiData.releases, "yoy");
    var pce = extractPceSeries(pceData && pceData.releases, "yoy");

    var map = {};
    function ensure(ym) {
      if (!ym) return null;
      if (!map[ym]) {
        map[ym] = {
          ym: ym,
          label: shortYm(ym),
          zhLabel: zhYm(ym),
          cpiYoy: null, cpiCoreYoy: null, cpiId: null,
          pceYoy: null, pceCoreYoy: null, pceId: null,
          nfpK: null, nfpRevK: null, unemployment: null, aheYoy: null, nfpId: null,
          fedMid: null, fedRange: "", fedAction: "", fomcId: null,
          realRate: null
        };
      }
      return map[ym];
    }

    cpi.forEach(function (x) {
      var row = ensure(x.ym);
      if (!row) return;
      row.cpiYoy = x.headlineYoy;
      row.cpiCoreYoy = x.coreYoy;
      row.cpiId = x.id;
    });
    pce.forEach(function (x) {
      var row = ensure(x.ym);
      if (!row) return;
      row.pceYoy = x.headlineYoy;
      row.pceCoreYoy = x.coreYoy;
      row.pceId = x.id;
    });
    nfp.forEach(function (x) {
      var row = ensure(x.ym);
      if (!row) return;
      row.nfpK = x.payrollInit;
      row.nfpRevK = x.payrollRev;
      row.unemployment = x.unemployment;
      row.aheYoy = x.aheYoy;
      row.nfpId = x.id;
    });
    fomc.forEach(function (x) {
      var row = ensure(x.ym);
      if (!row) return;
      row.fedMid = x.mid;
      row.fedRange = x.range;
      row.fedAction = x.action;
      row.fomcId = x.id;
    });

    var keys = Object.keys(map).sort();
    // 沿时间轴结转最近的联邦基金利率（非议息月份沿用上次决议区间），用于计算当月实际利率
    var curFed = null;
    keys.forEach(function (ym) {
      var r = map[ym];
      if (isNum(r.fedMid)) {
        curFed = { mid: r.fedMid, range: r.fedRange };
      } else if (curFed) {
        r.fedMid = curFed.mid;
        r.fedRange = curFed.range;
      }
      if (isNum(r.fedMid) && isNum(r.pceCoreYoy)) {
        r.realRate = Math.round((r.fedMid - r.pceCoreYoy) * 100) / 100;
      }
    });

    return keys.map(function (k) { return map[k]; });
  }

  // =========================================================================
  // 2. FOMC 声明词级 Redline Diff 引擎
  // =========================================================================
  function tokenize(text) {
    if (!text) return [];
    // 按单词/标点/空白切分，保留原格式
    return String(text).match(/[A-Za-z0-9]+(?:['’\-./%][A-Za-z0-9]+)*|\s+|[^\sA-Za-z0-9]/g) || [];
  }

  function wordSet(text) {
    var m = String(text || "").toLowerCase().match(/[a-z0-9]+/g) || [];
    var set = {};
    for (var i = 0; i < m.length; i++) set[m[i]] = true;
    return set;
  }

  function jaccardSim(a, b) {
    var sa = wordSet(a), sb = wordSet(b);
    var ka = Object.keys(sa), kb = Object.keys(sb);
    if (!ka.length && !kb.length) return 1;
    if (!ka.length || !kb.length) return 0;
    var inter = 0;
    for (var i = 0; i < ka.length; i++) if (sb[ka[i]]) inter++;
    var union = ka.length + kb.length - inter;
    return union > 0 ? inter / union : 0;
  }

  function diffTokens(prevText, currText) {
    var a = tokenize(prevText);
    var b = tokenize(currText);
    var m = a.length, n = b.length;
    if (!m && !n) return { ops: [], added: 0, removed: 0, changed: false };
    if (prevText === currText) {
      return { ops: [{ type: "eq", text: currText }], added: 0, removed: 0, changed: false };
    }
    // 跳过公共前后缀以缩小 DP 矩阵
    var pre = 0;
    while (pre < m && pre < n && a[pre] === b[pre]) pre++;
    var suf = 0;
    while (suf < (m - pre) && suf < (n - pre) && a[m - 1 - suf] === b[n - 1 - suf]) suf++;

    var aMid = a.slice(pre, m - suf);
    var bMid = b.slice(pre, n - suf);
    var am = aMid.length, bn = bMid.length;

    var midOps = [];
    // 极长异常段保底（防极端输入卡顿）
    if (am * bn > 160000) {
      if (am) midOps.push({ type: "del", text: aMid.join("") });
      if (bn) midOps.push({ type: "ins", text: bMid.join("") });
    } else {
      var dp = [];
      for (var i = 0; i <= am; i++) {
        dp[i] = new Array(bn + 1);
        for (var j = 0; j <= bn; j++) dp[i][j] = 0;
      }
      for (var r = am - 1; r >= 0; r--) {
        for (var c = bn - 1; c >= 0; c--) {
          if (aMid[r] === bMid[c]) dp[r][c] = dp[r + 1][c + 1] + 1;
          else dp[r][c] = dp[r + 1][c] >= dp[r][c + 1] ? dp[r + 1][c] : dp[r][c + 1];
        }
      }
      var x = 0, y = 0;
      while (x < am && y < bn) {
        if (aMid[x] === bMid[y]) {
          midOps.push({ type: "eq", text: aMid[x] });
          x++; y++;
        } else if (dp[x + 1][y] >= dp[x][y + 1]) {
          midOps.push({ type: "del", text: aMid[x] });
          x++;
        } else {
          midOps.push({ type: "ins", text: bMid[y] });
          y++;
        }
      }
      while (x < am) { midOps.push({ type: "del", text: aMid[x++] }); }
      while (y < bn) { midOps.push({ type: "ins", text: bMid[y++] }); }
    }

    var rawOps = [];
    if (pre > 0) rawOps.push({ type: "eq", text: a.slice(0, pre).join("") });
    for (var k = 0; k < midOps.length; k++) rawOps.push(midOps[k]);
    if (suf > 0) rawOps.push({ type: "eq", text: a.slice(m - suf).join("") });

    // 合并相邻同类操作，顺便统计实际英文词增删数
    var merged = [];
    var added = 0, removed = 0;
    for (var u = 0; u < rawOps.length; u++) {
      var op = rawOps[u];
      if (!op.text) continue;
      if (op.type === "ins" && /[A-Za-z0-9]/.test(op.text)) {
        added += (op.text.match(/[A-Za-z0-9]+/g) || []).length;
      } else if (op.type === "del" && /[A-Za-z0-9]/.test(op.text)) {
        removed += (op.text.match(/[A-Za-z0-9]+/g) || []).length;
      }
      if (merged.length && merged[merged.length - 1].type === op.type) {
        merged[merged.length - 1].text += op.text;
      } else {
        merged.push({ type: op.type, text: op.text });
      }
    }
    var changed = merged.some(function (o) { return o.type !== "eq" && /\S/.test(o.text); });
    return { ops: merged, added: added, removed: removed, changed: changed };
  }

  function diffParagraphs(prevParas, currParas) {
    var prev = Array.isArray(prevParas) ? prevParas.filter(Boolean) : [];
    var curr = Array.isArray(currParas) ? currParas.filter(Boolean) : [];
    var m = prev.length, n = curr.length;
    // 用带相似度得分的顺序对齐 DP 匹配段落（允许段落数从 5 变 4 或 4 变 5 而不错位）
    var dp = [];
    var choice = [];
    for (var i = 0; i <= m; i++) {
      dp[i] = new Array(n + 1);
      choice[i] = new Array(n + 1);
      for (var j = 0; j <= n; j++) { dp[i][j] = 0; choice[i][j] = 0; }
    }
    for (var r = m - 1; r >= 0; r--) {
      for (var c = n - 1; c >= 0; c--) {
        var sim = jaccardSim(prev[r], curr[c]);
        var matchScore = sim >= 0.22 ? (sim + 0.05 + dp[r + 1][c + 1]) : -1;
        var skipPrev = dp[r + 1][c];
        var skipCurr = dp[r][c + 1];
        if (matchScore >= skipPrev && matchScore >= skipCurr) {
          dp[r][c] = matchScore;
          choice[r][c] = 1; // align (r, c)
        } else if (skipPrev >= skipCurr) {
          dp[r][c] = skipPrev;
          choice[r][c] = 2; // prev[r] removed
        } else {
          dp[r][c] = skipCurr;
          choice[r][c] = 3; // curr[c] added
        }
      }
    }

    var blocks = [];
    var pi = 0, ci = 0;
    while (pi < m && ci < n) {
      var ch = choice[pi][ci];
      if (ch === 1) {
        var d = diffTokens(prev[pi], curr[ci]);
        blocks.push({
          kind: d.changed ? "mod" : "eq",
          prevIdx: pi + 1,
          currIdx: ci + 1,
          ops: d.ops,
          added: d.added,
          removed: d.removed
        });
        pi++; ci++;
      } else if (ch === 2) {
        var dDel = diffTokens(prev[pi], "");
        blocks.push({ kind: "del", prevIdx: pi + 1, currIdx: null, ops: dDel.ops, added: 0, removed: dDel.removed });
        pi++;
      } else {
        var dIns = diffTokens("", curr[ci]);
        blocks.push({ kind: "ins", prevIdx: null, currIdx: ci + 1, ops: dIns.ops, added: dIns.added, removed: 0 });
        ci++;
      }
    }
    while (pi < m) {
      var remDel = diffTokens(prev[pi], "");
      blocks.push({ kind: "del", prevIdx: pi + 1, currIdx: null, ops: remDel.ops, added: 0, removed: remDel.removed });
      pi++;
    }
    while (ci < n) {
      var remIns = diffTokens("", curr[ci]);
      blocks.push({ kind: "ins", prevIdx: null, currIdx: ci + 1, ops: remIns.ops, added: remIns.added, removed: 0 });
      ci++;
    }

    var totalAdded = 0, totalRemoved = 0, changedBlocks = 0, sameBlocks = 0;
    blocks.forEach(function (b) {
      totalAdded += b.added;
      totalRemoved += b.removed;
      if (b.kind === "eq") sameBlocks++;
      else changedBlocks++;
    });
    return {
      blocks: blocks,
      totalAdded: totalAdded,
      totalRemoved: totalRemoved,
      changedBlocks: changedBlocks,
      sameBlocks: sameBlocks
    };
  }

  function diffToPlainText(curr, prev, res) {
    var lines = [
      "FOMC Statement Diff: " + (curr.decisionDate || curr.id) + " vs " + (prev.decisionDate || prev.id),
      "Added words: +" + res.totalAdded + " | Removed words: -" + res.totalRemoved,
      ""
    ];
    res.blocks.forEach(function (b, idx) {
      var tag = b.kind === "eq" ? "[UNCHANGED]" : b.kind === "ins" ? "[ADDED PARAGRAPH]" : b.kind === "del" ? "[REMOVED PARAGRAPH]" : "[CHANGED]";
      var txt = b.ops.map(function (o) {
        if (o.type === "ins") return "{+" + o.text + "+}";
        if (o.type === "del") return "[-" + o.text + "-]";
        return o.text;
      }).join("");
      lines.push("P" + (idx + 1) + " " + tag + " " + txt);
    });
    return lines.join("\n");
  }

  function renderFomcDiffTab(curr, allMeetings, opts) {
    opts = opts || {};
    var held = (Array.isArray(allMeetings) ? allMeetings : []).filter(function (m) {
      return m && m.status === "held" && Array.isArray(m.statementEn) && m.statementEn.length;
    }).slice().sort(function (a, b) {
      return String(a.decisionDate || "").localeCompare(String(b.decisionDate || ""));
    });

    if (!curr || !Array.isArray(curr.statementEn) || !curr.statementEn.length) {
      return '<p class="muted">本次会议尚未收录英文声明原文，暂无法对比。</p>';
    }
    var curIdx = -1;
    for (var i = 0; i < held.length; i++) if (held[i].id === curr.id) { curIdx = i; break; }
    var candidates = held.filter(function (m) { return m.id !== curr.id; });
    if (!candidates.length) {
      return '<div class="search-note">当前仅有 1 期已召开声明，暂无其他历史会议可进行措辞对比。</div>';
    }
    var defaultPrev = curIdx > 0 ? held[curIdx - 1] : null;
    var baseId = opts.baseId || (defaultPrev ? defaultPrev.id : candidates[candidates.length - 1].id);
    var prev = null;
    for (var j = 0; j < candidates.length; j++) if (candidates[j].id === baseId) { prev = candidates[j]; break; }
    if (!prev) prev = defaultPrev || candidates[candidates.length - 1];

    var onlyChanged = !!opts.onlyChanged;
    var res = diffParagraphs(prev.statementEn, curr.statementEn);

    var selectOpts = candidates.slice().reverse().map(function (m) {
      var tag = defaultPrev && m.id === defaultPrev.id ? "（紧邻上次）" : "";
      return '<option value="' + esc(m.id) + '"' + (m.id === prev.id ? " selected" : "") + '>' +
        esc(m.decisionDate + " · " + (m.targetRange || "") + tag) + "</option>";
    }).join("");

    var h = '<div class="fomc-diff-bar">' +
      '<label class="fomc-diff-sel"><span>对比基准会议：</span>' +
        '<select data-fomc-diff-base="' + esc(curr.id) + '" aria-label="选择对比的基准 FOMC 会议">' + selectOpts + "</select>" +
      "</label>" +
      '<div class="fomc-diff-stats">' +
        '<span class="fomc-diff-pill is-ins">+' + res.totalAdded + ' 词新增</span>' +
        '<span class="fomc-diff-pill is-del">−' + res.totalRemoved + ' 词删减</span>' +
        '<span class="fomc-diff-pill">' + res.changedBlocks + ' 段变动 / ' + res.sameBlocks + ' 段不变</span>' +
      "</div>" +
      '<div class="fomc-diff-ops">' +
        '<button type="button" class="btn pf-btn-sm' + (onlyChanged ? " is-active" : "") + '" data-fomc-diff-filter="' + (onlyChanged ? "all" : "changed") + '" aria-pressed="' + onlyChanged + '">' +
          (onlyChanged ? "显示全部段落" : "仅看变动段落") +
        "</button>" +
        '<button type="button" class="btn pf-btn-sm" data-fomc-diff-copy="1">复制 Diff</button>' +
        '<span class="em-copy-status muted small" aria-live="polite"></span>' +
      "</div>" +
    "</div>";

    var metaTip = '<div class="fomc-diff-legend">' +
      '<span>基准：<b>' + esc(prev.usDateText || prev.decisionDate) + '</b>（' + esc(prev.targetRange || "—") + '）</span>' +
      '<span aria-hidden="true">→</span>' +
      '<span>本期：<b>' + esc(curr.usDateText || curr.decisionDate) + '</b>（' + esc(curr.targetRange || "—") + '）</span>' +
      '<span class="fomc-diff-key"><ins class="fomc-diff-ins">绿色下划线</ins> 本期新增 · <del class="fomc-diff-del">红色删除线</del> 相对基准删去</span>' +
    "</div>";
    h += metaTip;

    var shown = onlyChanged ? res.blocks.filter(function (b) { return b.kind !== "eq"; }) : res.blocks;
    if (!shown.length) {
      h += '<div class="search-note">两期 FOMC 官方声明英文原文完全一致，无措辞变动。</div>';
    } else {
      h += '<div class="fomc-diff-body" lang="en">' + shown.map(function (b) {
        var badge = b.kind === "eq" ? '<span class="fd-b fd-b-eq">未变动</span>'
          : b.kind === "ins" ? '<span class="fd-b fd-b-ins">新增段落</span>'
          : b.kind === "del" ? '<span class="fd-b fd-b-del">删去段落</span>'
          : '<span class="fd-b fd-b-mod">措辞调整（+' + b.added + ' / −' + b.removed + '）</span>';
        var paraTag = b.currIdx ? "第 " + b.currIdx + " 段" : ("原第 " + b.prevIdx + " 段");
        var content = b.ops.map(function (o) {
          if (o.type === "ins") return '<ins class="fomc-diff-ins">' + esc(o.text) + "</ins>";
          if (o.type === "del") return '<del class="fomc-diff-del">' + esc(o.text) + "</del>";
          return esc(o.text);
        }).join("");
        return '<div class="fomc-diff-para is-' + b.kind + '">' +
          '<div class="fomc-diff-phead"><span class="muted small">' + esc(paraTag) + '</span>' + badge + '</div>' +
          '<p>' + content + "</p>" +
        "</div>";
      }).join("") + "</div>";
    }
    return h;
  }

  function getFomcDiffPlainText(curr, allMeetings, baseId) {
    var held = (Array.isArray(allMeetings) ? allMeetings : []).filter(function (m) {
      return m && m.status === "held" && Array.isArray(m.statementEn) && m.statementEn.length;
    }).slice().sort(function (a, b) {
      return String(a.decisionDate || "").localeCompare(String(b.decisionDate || ""));
    });
    if (!curr || !Array.isArray(curr.statementEn) || !curr.statementEn.length) return "";
    var prev = null;
    if (baseId) {
      for (var i = 0; i < held.length; i++) if (held[i].id === baseId) { prev = held[i]; break; }
    }
    if (!prev) {
      for (var j = 0; j < held.length; j++) if (held[j].id === curr.id && j > 0) { prev = held[j - 1]; break; }
    }
    if (!prev) return "";
    return diffToPlainText(curr, prev, diffParagraphs(prev.statementEn, curr.statementEn));
  }

  // =========================================================================
  // 3. 原生 SVG 趋势图渲染器（4 个子模块 + 宏观全景联动总图）
  // =========================================================================
  var chartStore = {}; // chartId -> { kind, points, mode, clickAttr }

  function niceBounds(vals, extraVals, padRatio) {
    var all = [];
    (vals || []).forEach(function (v) { if (isNum(v)) all.push(v); });
    (extraVals || []).forEach(function (v) { if (isNum(v)) all.push(v); });
    if (!all.length) return { lo: 0, hi: 1 };
    var lo = Math.min.apply(null, all);
    var hi = Math.max.apply(null, all);
    if (hi === lo) {
      var d = Math.max(Math.abs(lo) * 0.15, 0.5);
      return { lo: lo - d, hi: hi + d };
    }
    var pad = (hi - lo) * (padRatio || 0.14);
    return { lo: lo - pad, hi: hi + pad };
  }

  function svgGridLines(lo, hi, Lp, Rp, Tp, Bp, count, fmtFn) {
    var out = "";
    var n = count || 4;
    for (var i = 0; i <= n; i++) {
      var t = i / n;
      var val = hi - t * (hi - lo);
      var yy = Tp + t * (Bp - Tp);
      out += '<line x1="' + Lp + '" x2="' + Rp + '" y1="' + yy.toFixed(1) + '" y2="' + yy.toFixed(1) + '" stroke="var(--border)" stroke-width="1" stroke-dasharray="' + (i === n ? "" : "3,3") + '"/>';
      out += '<text x="' + (Lp - 8) + '" y="' + (yy + 4).toFixed(1) + '" text-anchor="end" fill="var(--text-3)" font-size="11">' + esc(fmtFn(val)) + "</text>";
    }
    return out;
  }

  function svgXLabels(items, xFn, Bp, maxLabels) {
    var n = items.length;
    if (!n) return "";
    var step = Math.max(1, Math.ceil(n / (maxLabels || 8)));
    var out = "";
    for (var i = 0; i < n; i++) {
      if (i % step !== 0 && i !== n - 1) continue;
      if (i !== n - 1 && n - 1 - i < step * 0.45) continue;
      out += '<text x="' + xFn(i).toFixed(1) + '" y="' + (Bp + 18) + '" text-anchor="middle" fill="var(--text-3)" font-size="11">' + esc(items[i].label) + "</text>";
    }
    return out;
  }

  function polylineSegments(items, valFn, xFn, yFn, stroke, width, dash) {
    var segs = [];
    var cur = [];
    for (var i = 0; i < items.length; i++) {
      var v = valFn(items[i]);
      if (isNum(v)) {
        cur.push(xFn(i).toFixed(1) + "," + yFn(v).toFixed(1));
      } else if (cur.length) {
        segs.push(cur);
        cur = [];
      }
    }
    if (cur.length) segs.push(cur);
    return segs.map(function (pts) {
      if (pts.length < 2) return "";
      return '<polyline fill="none" stroke="' + stroke + '" stroke-width="' + (width || 2.2) + '"' +
        (dash ? ' stroke-dasharray="' + dash + '"' : "") +
        ' stroke-linejoin="round" stroke-linecap="round" points="' + pts.join(" ") + '"/>';
    }).join("");
  }

  function renderReadoutHtml(cfg, idx) {
    var pts = cfg.points || [];
    if (!pts.length) return "";
    var i = isNum(idx) && idx >= 0 && idx < pts.length ? idx : pts.length - 1;
    var p = pts[i];
    if (cfg.kind === "fomc") {
      var actTxt = p.action === "hike" ? ("加息 +" + Math.abs(p.changeBp) + "bp")
        : p.action === "cut" ? ("降息 −" + Math.abs(p.changeBp) + "bp") : "维持不变";
      return '<b>' + esc(p.usDateText) + '</b> · 目标区间 <b>' + esc(p.range) + '</b> · ' + esc(actTxt) +
        ' · 投票 ' + esc(p.vote) + (p.sep ? ' · <span class="mch-tag">含点阵图</span>' : "");
    }
    if (cfg.kind === "nfp") {
      var revNote = isNum(p.payrollRev) && isNum(p.payrollInit) && Math.abs(p.payrollRev - p.payrollInit) >= 0.5
        ? "（修正 " + fmtK(p.payrollRev) + "）" : "";
      return '<b>' + esc(p.refLabel) + '</b> · 新增非农 <b>' + esc(fmtK(p.payrollInit)) + esc(revNote) +
        '</b> · 失业率 <b>' + esc(fmtPct(p.unemployment, 1, false)) + '</b> · 时薪同比 <b>' + esc(fmtPct(p.aheYoy, 1, true)) + "</b>";
    }
    if (cfg.kind === "cpi") {
      var isMom = cfg.mode === "mom";
      var hVal = isMom ? p.headlineMom : p.headlineYoy;
      var cVal = isMom ? p.coreMom : p.coreYoy;
      var missNote = !isMom && !isNum(hVal) ? ' <span class="muted">（该期同比未公布，可切至环比查看）</span>' : "";
      return '<b>' + esc(p.refLabel) + '</b> · ' + (isMom ? "CPI 环比" : "CPI 同比") + ' <b>' + esc(fmtPct(hVal, 1, true)) +
        '</b> · ' + (isMom ? "核心环比" : "核心同比") + ' <b>' + esc(fmtPct(cVal, 1, true)) + "</b>" + missNote;
    }
    if (cfg.kind === "pce") {
      var isMomP = cfg.mode === "mom";
      return '<b>' + esc(p.refLabel) + '</b> · ' + (isMomP ? "核心 PCE 环比" : "核心 PCE 同比") + ' <b>' + esc(fmtPct(isMomP ? p.coreMom : p.coreYoy, 1, true)) +
        '</b> · ' + (isMomP ? "PCE 环比" : "PCE 同比") + ' <b>' + esc(fmtPct(isMomP ? p.headlineMom : p.headlineYoy, 1, true)) + "</b>";
    }
    if (cfg.kind === "overview") {
      return '<b>' + esc(p.zhLabel) + '</b>' +
        ' · 利率 <b>' + esc(p.fedRange || (isNum(p.fedMid) ? p.fedMid.toFixed(2) + "%" : "—")) + '</b>' +
        ' · 核心PCE <b>' + esc(fmtPct(p.pceCoreYoy, 1, false)) + '</b>' +
        ' · CPI <b>' + esc(fmtPct(p.cpiYoy, 1, false)) + '</b>' +
        ' · 失业率 <b>' + esc(fmtPct(p.unemployment, 1, false)) + '</b>' +
        (isNum(p.realRate) ? ' · 实际利率 <b>' + esc(fmtPct(p.realRate, 2, true)) + "</b>" : "");
    }
    return "";
  }

  function renderFomcChartCard(meetings) {
    var pts = extractFomcSeries(meetings);
    if (!pts.length) return "";
    var cid = "mch-fomc";
    var cfg = { kind: "fomc", points: pts, clickAttr: "fomc" };
    chartStore[cid] = cfg;

    var W = 680, Hh = 200, Lp = 52, Rp = W - 20, Tp = 22, Bp = Hh - 32;
    var pw = Rp - Lp, ph = Bp - Tp;
    var bnd = niceBounds(pts.map(function (p) { return p.low; }), pts.map(function (p) { return p.high; }), 0.25);
    bnd.lo = Math.max(0, Math.floor(bnd.lo * 4) / 4);
    bnd.hi = Math.ceil(bnd.hi * 4) / 4;
    if (bnd.hi - bnd.lo < 0.75) { bnd.lo = Math.max(0, bnd.lo - 0.25); bnd.hi += 0.25; }

    function x(i) { return pts.length > 1 ? Lp + (i / (pts.length - 1)) * pw : Lp + pw / 2; }
    function y(v) { return Tp + (1 - (v - bnd.lo) / (bnd.hi - bnd.lo)) * ph; }

    // 阶梯区间带 polygon（上界正序 + 下界逆序）
    var topStep = [], botStep = [], midStep = [];
    for (var i = 0; i < pts.length; i++) {
      var xi = x(i);
      if (i > 0) {
        topStep.push(xi.toFixed(1) + "," + y(pts[i - 1].high).toFixed(1));
        botStep.push(xi.toFixed(1) + "," + y(pts[i - 1].low).toFixed(1));
        midStep.push(xi.toFixed(1) + "," + y(pts[i - 1].mid).toFixed(1));
      }
      topStep.push(xi.toFixed(1) + "," + y(pts[i].high).toFixed(1));
      botStep.push(xi.toFixed(1) + "," + y(pts[i].low).toFixed(1));
      midStep.push(xi.toFixed(1) + "," + y(pts[i].mid).toFixed(1));
    }
    var bandPts = topStep.concat(botStep.slice().reverse()).join(" ");

    var dots = pts.map(function (p, idx) {
      var cx = x(idx), cy = y(p.mid);
      var fill = p.action === "hike" ? "var(--up)" : p.action === "cut" ? "var(--down)" : "var(--c1)";
      var badge = p.action !== "hold" && p.changeBp
        ? '<text x="' + cx.toFixed(1) + '" y="' + (y(p.high) - 6).toFixed(1) + '" text-anchor="middle" fill="' + fill + '" font-size="10.5" font-weight="600">' + esc((p.changeBp > 0 ? "+" : "−") + Math.abs(p.changeBp) + "bp") + "</text>"
        : "";
      return '<g class="mch-pt" data-mch-pt="' + idx + '">' +
        badge +
        '<circle cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="4.5" fill="' + fill + '" stroke="var(--surface)" stroke-width="1.8"/>' +
        '<rect x="' + (cx - 22).toFixed(1) + '" y="' + Tp + '" width="44" height="' + ph + '" fill="transparent" class="mch-hit" data-mch-chart="' + cid + '" data-mch-idx="' + idx + '"/>' +
      "</g>";
    }).join("");

    var svg = '<svg class="mch-svg" viewBox="0 0 ' + W + ' ' + Hh + '" role="img" aria-label="联邦基金目标利率阶梯趋势图">' +
      svgGridLines(bnd.lo, bnd.hi, Lp, Rp, Tp, Bp, 4, function (v) { return v.toFixed(2) + "%"; }) +
      '<line class="mch-cross" x1="' + x(pts.length - 1).toFixed(1) + '" x2="' + x(pts.length - 1).toFixed(1) + '" y1="' + Tp + '" y2="' + Bp + '" stroke="var(--border-strong)" stroke-width="1" stroke-dasharray="3,2"/>' +
      (pts.length > 1 ? '<polygon points="' + bandPts + '" fill="var(--c1)" fill-opacity="0.16"/>' : "") +
      (pts.length > 1 ? '<polyline fill="none" stroke="var(--c1)" stroke-width="2.2" points="' + midStep.join(" ") + '"/>' : "") +
      dots +
      svgXLabels(pts, x, Bp, 8) +
    "</svg>";

    return '<div class="mch-card" data-mch-box="' + cid + '">' +
      '<div class="mch-head">' +
        '<div class="mch-title"><b>联邦基金目标利率路径</b><span class="muted small">点击节点可定位对应会议卡片</span></div>' +
        '<div class="mch-legend"><span><i class="mch-sw" style="background:var(--c1)"></i>目标区间与中枢</span><span><i class="mch-dot" style="background:var(--up)"></i>加息</span><span><i class="mch-dot" style="background:var(--down)"></i>降息</span></div>' +
      "</div>" +
      '<div class="mch-readout" data-mch-readout>' + renderReadoutHtml(cfg, pts.length - 1) + "</div>" +
      '<div class="mch-svg-wrap">' + svg + "</div>" +
    "</div>";
  }

  function renderNfpChartCard(releases, mode) {
    var curMode = mode === "revised" ? "revised" : "initial";
    var pts = extractNfpSeries(releases, curMode);
    if (!pts.length) return "";
    var cid = "mch-nfp";
    var cfg = { kind: "nfp", mode: curMode, points: pts, clickAttr: "nfp" };
    chartStore[cid] = cfg;

    var W = 680, Hh = 220, Lp = 54, Rp = W - 46, Tp = 22, Bp = Hh - 32;
    var pw = Rp - Lp, ph = Bp - Tp;

    var payVals = pts.map(function (p) { return p.payroll; }).filter(isNum);
    var pBnd = niceBounds(payVals.concat([0]), [], 0.18);
    if (pBnd.lo > 0) pBnd.lo = 0;
    if (pBnd.hi < 0) pBnd.hi = 0;

    var urVals = pts.map(function (p) { return p.unemployment; }).filter(isNum);
    var uBnd = niceBounds(urVals, [], 0.25);
    uBnd.lo = Math.max(0, Math.floor((uBnd.lo - 0.1) * 5) / 5);
    uBnd.hi = Math.ceil((uBnd.hi + 0.1) * 5) / 5;

    var slot = pw / Math.max(pts.length, 1);
    var barW = Math.max(10, Math.min(28, slot * 0.56));
    function x(i) { return Lp + (i + 0.5) * slot; }
    function yPay(v) { return Tp + (1 - (v - pBnd.lo) / (pBnd.hi - pBnd.lo)) * ph; }
    function yUr(v) { return Tp + (1 - (v - uBnd.lo) / (uBnd.hi - uBnd.lo)) * ph; }
    var y0 = yPay(0);

    // 右轴失业率刻度
    var rAxis = "";
    for (var ri = 0; ri <= 4; ri++) {
      var rt = ri / 4;
      var rv = uBnd.hi - rt * (uBnd.hi - uBnd.lo);
      var ryy = Tp + rt * ph;
      rAxis += '<text x="' + (Rp + 8) + '" y="' + (ryy + 4).toFixed(1) + '" text-anchor="start" fill="var(--c2)" font-size="11">' + rv.toFixed(1) + "%</text>";
    }

    var bars = pts.map(function (p, idx) {
      var cx = x(idx);
      var bar = "";
      if (isNum(p.payroll)) {
        var yv = yPay(p.payroll);
        var top = Math.min(y0, yv);
        var bh = Math.max(1.5, Math.abs(yv - y0));
        var fill = p.payroll >= 150 ? "var(--pos)" : p.payroll >= 0 ? "var(--c1)" : "var(--neg)";
        bar = '<rect x="' + (cx - barW / 2).toFixed(1) + '" y="' + top.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="2.5" fill="' + fill + '" fill-opacity="0.82"/>';
      }
      var uDot = isNum(p.unemployment)
        ? '<circle cx="' + cx.toFixed(1) + '" cy="' + yUr(p.unemployment).toFixed(1) + '" r="3.6" fill="var(--c2)" stroke="var(--surface)" stroke-width="1.5"/>'
        : "";
      return '<g class="mch-pt" data-mch-pt="' + idx + '">' + bar + uDot +
        '<rect x="' + (cx - slot / 2).toFixed(1) + '" y="' + Tp + '" width="' + slot.toFixed(1) + '" height="' + ph + '" fill="transparent" class="mch-hit" data-mch-chart="' + cid + '" data-mch-idx="' + idx + '"/>' +
      "</g>";
    }).join("");

    var svg = '<svg class="mch-svg" viewBox="0 0 ' + W + ' ' + Hh + '" role="img" aria-label="美国非农新增就业与失业率双轴趋势图">' +
      svgGridLines(pBnd.lo, pBnd.hi, Lp, Rp, Tp, Bp, 4, function (v) { return Math.round(v) + "K"; }) +
      rAxis +
      '<line x1="' + Lp + '" x2="' + Rp + '" y1="' + y0.toFixed(1) + '" y2="' + y0.toFixed(1) + '" stroke="var(--text-3)" stroke-width="1"/>' +
      '<line class="mch-cross" x1="' + x(pts.length - 1).toFixed(1) + '" x2="' + x(pts.length - 1).toFixed(1) + '" y1="' + Tp + '" y2="' + Bp + '" stroke="var(--border-strong)" stroke-width="1" stroke-dasharray="3,2"/>' +
      bars +
      polylineSegments(pts, function (p) { return p.unemployment; }, x, yUr, "var(--c2)", 2.2) +
      svgXLabels(pts, x, Bp, 8) +
    "</svg>";

    return '<div class="mch-card" data-mch-box="' + cid + '">' +
      '<div class="mch-head">' +
        '<div class="mch-title"><b>非农新增就业与失业率走势</b><span class="muted small">柱图左轴（K）· 折线右轴（失业率 %）</span></div>' +
        '<div class="mch-controls">' +
          '<div class="seg" role="group" aria-label="非农数据口径">' +
            '<button type="button" data-mch-nfp-mode="initial" aria-pressed="' + (curMode === "initial") + '">首次公布值</button>' +
            '<button type="button" data-mch-nfp-mode="revised" aria-pressed="' + (curMode === "revised") + '">最新修正值</button>' +
          "</div>" +
          '<div class="mch-legend"><span><i class="mch-sw" style="background:var(--c1)"></i>新增非农</span><span><i class="mch-sw" style="background:var(--neg)"></i>负增长</span><span><i class="mch-ln" style="background:var(--c2)"></i>失业率</span></div>' +
        "</div>" +
      "</div>" +
      '<div class="mch-readout" data-mch-readout>' + renderReadoutHtml(cfg, pts.length - 1) + "</div>" +
      '<div class="mch-svg-wrap">' + svg + "</div>" +
    "</div>";
  }

  function renderInflationChartCard(kind, releases, mode) {
    var curMode = mode === "mom" ? "mom" : "yoy";
    var isCpi = kind === "cpi";
    var pts = isCpi ? extractCpiSeries(releases, curMode) : extractPceSeries(releases, curMode);
    if (!pts.length) return "";
    var cid = "mch-" + kind;
    var cfg = { kind: kind, mode: curMode, points: pts, clickAttr: kind };
    chartStore[cid] = cfg;

    var W = 680, Hh = 215, Lp = 48, Rp = W - 20, Tp = 22, Bp = Hh - 32;
    var pw = Rp - Lp, ph = Bp - Tp;

    var hVals = pts.map(function (p) { return p.headline; }).filter(isNum);
    var cVals = pts.map(function (p) { return p.core; }).filter(isNum);
    var refLine = curMode === "yoy" ? 2.0 : 0.0;
    var bnd = niceBounds(hVals.concat(cVals), [refLine], 0.16);
    if (curMode === "yoy") {
      bnd.lo = Math.min(1.5, Math.floor(bnd.lo * 2) / 2);
      bnd.hi = Math.ceil(bnd.hi * 2) / 2;
    } else {
      bnd.lo = Math.min(-0.2, Math.floor(bnd.lo * 10) / 10);
      bnd.hi = Math.max(0.5, Math.ceil(bnd.hi * 10) / 10);
    }

    function x(i) { return pts.length > 1 ? Lp + (i / (pts.length - 1)) * pw : Lp + pw / 2; }
    function y(v) { return Tp + (1 - (v - bnd.lo) / (bnd.hi - bnd.lo)) * ph; }
    var yRef = y(refLine);

    var primaryColor = isCpi ? "var(--c1)" : "var(--c5)"; // PCE 核心为主线
    var secondaryColor = isCpi ? "var(--c2)" : "var(--c3)";
    var headlineColor = isCpi ? primaryColor : secondaryColor;
    var coreColor = isCpi ? secondaryColor : primaryColor;

    var slotW = pts.length > 1 ? pw / (pts.length - 1) : pw;
    var dots = pts.map(function (p, idx) {
      var cx = x(idx);
      var out = "";
      if (isNum(p.headline)) {
        out += '<circle cx="' + cx.toFixed(1) + '" cy="' + y(p.headline).toFixed(1) + '" r="3.5" fill="' + headlineColor + '" stroke="var(--surface)" stroke-width="1.4"/>';
      }
      if (isNum(p.core)) {
        out += '<circle cx="' + cx.toFixed(1) + '" cy="' + y(p.core).toFixed(1) + '" r="3.5" fill="' + coreColor + '" stroke="var(--surface)" stroke-width="1.4"/>';
      }
      if (!isNum(p.headline) && !isNum(p.core)) {
        out += '<line x1="' + cx.toFixed(1) + '" x2="' + cx.toFixed(1) + '" y1="' + (Tp + 4) + '" y2="' + (Bp - 4) + '" stroke="var(--text-3)" stroke-width="1" stroke-dasharray="2,3" opacity="0.6"/>';
      }
      return '<g class="mch-pt" data-mch-pt="' + idx + '">' + out +
        '<rect x="' + Math.max(Lp, cx - slotW / 2).toFixed(1) + '" y="' + Tp + '" width="' + Math.max(20, slotW).toFixed(1) + '" height="' + ph + '" fill="transparent" class="mch-hit" data-mch-chart="' + cid + '" data-mch-idx="' + idx + '"/>' +
      "</g>";
    }).join("");

    var refLabel = curMode === "yoy" ? "美联储 2.0% 目标" : "0% 持平线";
    var svg = '<svg class="mch-svg" viewBox="0 0 ' + W + ' ' + Hh + '" role="img" aria-label="' + esc(isCpi ? "美国 CPI 通胀趋势图" : "美国 PCE 通胀趋势图") + '">' +
      svgGridLines(bnd.lo, bnd.hi, Lp, Rp, Tp, Bp, 4, function (v) { return v.toFixed(1) + "%"; }) +
      '<line x1="' + Lp + '" x2="' + Rp + '" y1="' + yRef.toFixed(1) + '" y2="' + yRef.toFixed(1) + '" stroke="var(--pos)" stroke-width="1.2" stroke-dasharray="5,4"/>' +
      '<text x="' + (Rp - 4) + '" y="' + (yRef - 5).toFixed(1) + '" text-anchor="end" fill="var(--pos)" font-size="10.5">' + esc(refLabel) + "</text>" +
      '<line class="mch-cross" x1="' + x(pts.length - 1).toFixed(1) + '" x2="' + x(pts.length - 1).toFixed(1) + '" y1="' + Tp + '" y2="' + Bp + '" stroke="var(--border-strong)" stroke-width="1" stroke-dasharray="3,2"/>' +
      polylineSegments(pts, function (p) { return p.headline; }, x, y, headlineColor, isCpi ? 2.4 : 2.0) +
      polylineSegments(pts, function (p) { return p.core; }, x, y, coreColor, isCpi ? 2.0 : 2.5) +
      dots +
      svgXLabels(pts, x, Bp, 8) +
    "</svg>";

    var modeAttr = isCpi ? "data-mch-cpi-mode" : "data-mch-pce-mode";
    return '<div class="mch-card" data-mch-box="' + cid + '">' +
      '<div class="mch-head">' +
        '<div class="mch-title"><b>' + (isCpi ? "美国 CPI 通胀走势" : "美国 PCE 通胀走势（按所属月份展开）") + '</b><span class="muted small">点击节点可定位对应报告卡片</span></div>' +
        '<div class="mch-controls">' +
          '<div class="seg" role="group" aria-label="通胀口径">' +
            '<button type="button" ' + modeAttr + '="yoy" aria-pressed="' + (curMode === "yoy") + '">同比 YoY</button>' +
            '<button type="button" ' + modeAttr + '="mom" aria-pressed="' + (curMode === "mom") + '">环比 MoM</button>' +
          "</div>" +
          '<div class="mch-legend">' +
            '<span><i class="mch-ln" style="background:' + headlineColor + '"></i>' + (isCpi ? "整体 CPI" : "整体 PCE") + "</span>" +
            '<span><i class="mch-ln" style="background:' + coreColor + '"></i>' + (isCpi ? "核心 CPI" : "核心 PCE") + "</span>" +
          "</div>" +
        "</div>" +
      "</div>" +
      '<div class="mch-readout" data-mch-readout>' + renderReadoutHtml(cfg, pts.length - 1) + "</div>" +
      '<div class="mch-svg-wrap">' + svg + "</div>" +
    "</div>";
  }

  function renderCpiChartCard(releases, mode) { return renderInflationChartCard("cpi", releases, mode); }
  function renderPceChartCard(releases, mode) { return renderInflationChartCard("pce", releases, mode); }

  // =========================================================================
  // 4. 「宏观全景」子 Tab（聚合 4 大宏观数据）
  // =========================================================================
  var ovCache = { loading: null, loaded: false, fomc: null, nfp: null, cpi: null, pce: null, failed: [] };
  var ovHidden = { fed: false, pceCore: false, cpi: false, unemp: false };

  function loadOverviewData(force) {
    if (!force && ovCache.loaded) return Promise.resolve(ovCache);
    if (!force && ovCache.loading) return ovCache.loading;
    var defs = [
      ["fomc", "data/fomc.json"],
      ["nfp", "data/nfp.json"],
      ["cpi", "data/cpi.json"],
      ["pce", "data/pce.json"]
    ];
    ovCache.loading = Promise.allSettled(defs.map(function (d) { return fetchJson(d[1], force); })).then(function (res) {
      ovCache.failed = [];
      res.forEach(function (r, idx) {
        var k = defs[idx][0];
        if (r.status === "fulfilled" && r.value && typeof r.value === "object") {
          ovCache[k] = r.value;
        } else {
          ovCache.failed.push(k.toUpperCase());
        }
      });
      ovCache.loaded = true;
      ovCache.loading = null;
      return ovCache;
    });
    return ovCache.loading;
  }

  function findById(list, id) {
    if (!Array.isArray(list) || !id) return null;
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === id) return list[i];
    return null;
  }

  function daysLeftStr(beijingDate) {
    if (!beijingDate) return "";
    var today = SD && SD.bjToday ? SD.bjToday() : new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    var a = Date.parse(today + "T00:00:00Z");
    var b = Date.parse(beijingDate + "T00:00:00Z");
    var d = Math.round((b - a) / 86400000);
    if (!isFinite(d)) return "";
    if (d < 0) return "待官方更新";
    if (d === 0) return "今日公布";
    if (d === 1) return "明天公布";
    return d + " 天后";
  }

  function renderOverviewKpis() {
    var fomc = ovCache.fomc, pce = ovCache.pce, cpi = ovCache.cpi, nfp = ovCache.nfp;
    var cards = [];

    // 1. FOMC
    var fLast = fomc ? findById(fomc.meetings, fomc.lastHeldMeetingId) : null;
    var fNext = fomc ? findById(fomc.meetings, fomc.nextMeetingId) : null;
    var fAct = fLast ? (fLast.action === "hike" ? "加息 +" + Math.abs(fLast.changeBp || 0) + "bp" : fLast.action === "cut" ? "降息 −" + Math.abs(fLast.changeBp || 0) + "bp" : "维持不变") : "—";
    cards.push('<button type="button" class="mov-kpi" data-mov-sub="fomc">' +
      '<div class="mov-kpi-hd"><span class="mc-badge mc-t-fomc">美联储 FOMC</span><span class="mov-kpi-go">明细 →</span></div>' +
      '<div class="mov-kpi-val">' + esc((fomc && fomc.currentTargetRange) || (fLast && fLast.targetRange) || "—") + '</div>' +
      '<div class="mov-kpi-sub">最近决议：' + esc(fLast ? fLast.decisionDate.slice(5) + " " + fAct : "—") + '</div>' +
      '<div class="mov-kpi-next">' + esc(fNext ? ("下次：" + (fNext.beijing && fNext.beijing.beijingDate ? fNext.beijing.beijingDate.slice(5) : fNext.decisionDate.slice(5)) + " · " + daysLeftStr(fNext.beijing && fNext.beijing.beijingDate)) : "暂无后续排期") + '</div>' +
    "</button>");

    // 2. Core PCE
    var pLast = pce ? findById(pce.releases, pce.latestReleasedId) : null;
    var pNext = pce ? findById(pce.releases, pce.nextReleaseId) : null;
    var pGap = pLast && isNum(pLast.coreYoy) ? (pLast.coreYoy - 2.0) : null;
    cards.push('<button type="button" class="mov-kpi" data-mov-sub="pce">' +
      '<div class="mov-kpi-hd"><span class="mc-badge mc-t-pce">核心 PCE 同比</span><span class="mov-kpi-go">明细 →</span></div>' +
      '<div class="mov-kpi-val">' + esc(pLast && isNum(pLast.coreYoy) ? fmtPct(pLast.coreYoy, 1, false) : "—") + '</div>' +
      '<div class="mov-kpi-sub">' + esc(pLast ? (pLast.refLabel + " · 核心环比 " + fmtPct(pLast.coreMom, 1, true) + (isNum(pGap) ? " · 距2%目标 " + fmtPct(pGap, 1, true) : "")) : "—") + '</div>' +
      '<div class="mov-kpi-next">' + esc(pNext ? ("下次：" + (pNext.beijing && pNext.beijing.beijingDate ? pNext.beijing.beijingDate.slice(5) : pNext.releaseDate.slice(5)) + " · " + daysLeftStr(pNext.beijing && pNext.beijing.beijingDate)) : "暂无后续排期") + '</div>' +
    "</button>");

    // 3. CPI
    var cLast = cpi ? findById(cpi.releases, cpi.latestReleasedId) : null;
    var cNext = cpi ? findById(cpi.releases, cpi.nextReleaseId) : null;
    cards.push('<button type="button" class="mov-kpi" data-mov-sub="cpi">' +
      '<div class="mov-kpi-hd"><span class="mc-badge mc-t-cpi">美国 CPI 同比</span><span class="mov-kpi-go">明细 →</span></div>' +
      '<div class="mov-kpi-val">' + esc(cLast && isNum(cLast.headlineYoy) ? fmtPct(cLast.headlineYoy, 1, false) : "—") + '</div>' +
      '<div class="mov-kpi-sub">' + esc(cLast ? (cLast.refLabel + " · 核心同比 " + fmtPct(cLast.coreYoy, 1, false) + " · 环比 " + fmtPct(cLast.headlineMom, 1, true)) : "—") + '</div>' +
      '<div class="mov-kpi-next">' + esc(cNext ? ("下次：" + (cNext.beijing && cNext.beijing.beijingDate ? cNext.beijing.beijingDate.slice(5) : cNext.releaseDate.slice(5)) + " · " + daysLeftStr(cNext.beijing && cNext.beijing.beijingDate)) : "暂无后续排期") + '</div>' +
    "</button>");

    // 4. NFP
    var nLast = nfp ? findById(nfp.releases, nfp.latestReleasedId) : null;
    var nNext = nfp ? findById(nfp.releases, nfp.nextReleaseId) : null;
    cards.push('<button type="button" class="mov-kpi" data-mov-sub="nfp">' +
      '<div class="mov-kpi-hd"><span class="mc-badge mc-t-nfp">美国非农 NFP</span><span class="mov-kpi-go">明细 →</span></div>' +
      '<div class="mov-kpi-val">' + esc(nLast ? fmtK(nLast.payrollChangeK) : "—") + '</div>' +
      '<div class="mov-kpi-sub">' + esc(nLast ? (nLast.refLabel + " · 失业率 " + fmtPct(nLast.unemploymentRate, 1, false) + " · 时薪 " + fmtPct(nLast.aheYoyPct, 1, true)) : "—") + '</div>' +
      '<div class="mov-kpi-next">' + esc(nNext ? ("下次：" + (nNext.beijing && nNext.beijing.beijingDate ? nNext.beijing.beijingDate.slice(5) : nNext.releaseDate.slice(5)) + " · " + daysLeftStr(nNext.beijing && nNext.beijing.beijingDate)) : "暂无后续排期") + '</div>' +
    "</button>");

    return '<div class="mov-kpi-grid">' + cards.join("") + "</div>";
  }

  function renderOverviewComboChart(matrix) {
    if (!matrix.length) return "";
    var cid = "mch-ov";
    var cfg = { kind: "overview", points: matrix };
    chartStore[cid] = cfg;

    var W = 680, Hh = 240, Lp = 48, Rp = W - 20, Tp = 22, Bp = Hh - 32;
    var pw = Rp - Lp, ph = Bp - Tp;

    var SERIES = [
      { key: "fed", label: "联邦基金利率中枢", color: "var(--c1)", get: function (p) { return p.fedMid; }, width: 2.5 },
      { key: "pceCore", label: "核心 PCE 同比", color: "var(--c5)", get: function (p) { return p.pceCoreYoy; }, width: 2.3 },
      { key: "cpi", label: "整体 CPI 同比", color: "var(--c2)", get: function (p) { return p.cpiYoy; }, width: 2.0 },
      { key: "unemp", label: "失业率", color: "var(--c3)", get: function (p) { return p.unemployment; }, width: 2.0, dash: "5,3" }
    ];

    var activeVals = [2.0];
    SERIES.forEach(function (s) {
      if (ovHidden[s.key]) return;
      matrix.forEach(function (p) { var v = s.get(p); if (isNum(v)) activeVals.push(v); });
    });
    var bnd = niceBounds(activeVals, [], 0.14);
    bnd.lo = Math.min(1.5, Math.floor(bnd.lo * 2) / 2);
    bnd.hi = Math.ceil(bnd.hi * 2) / 2;

    function x(i) { return matrix.length > 1 ? Lp + (i / (matrix.length - 1)) * pw : Lp + pw / 2; }
    function y(v) { return Tp + (1 - (v - bnd.lo) / (bnd.hi - bnd.lo)) * ph; }
    var y2 = y(2.0);
    var slotW = matrix.length > 1 ? pw / (matrix.length - 1) : pw;

    var lines = SERIES.map(function (s) {
      if (ovHidden[s.key]) return "";
      return polylineSegments(matrix, s.get, x, y, s.color, s.width, s.dash);
    }).join("");

    var ptsHtml = matrix.map(function (p, idx) {
      var cx = x(idx);
      var circles = SERIES.map(function (s) {
        if (ovHidden[s.key]) return "";
        var v = s.get(p);
        if (!isNum(v)) return "";
        return '<circle cx="' + cx.toFixed(1) + '" cy="' + y(v).toFixed(1) + '" r="3.2" fill="' + s.color + '" stroke="var(--surface)" stroke-width="1.3"/>';
      }).join("");
      return '<g class="mch-pt" data-mch-pt="' + idx + '">' + circles +
        '<rect x="' + Math.max(Lp, cx - slotW / 2).toFixed(1) + '" y="' + Tp + '" width="' + Math.max(18, slotW).toFixed(1) + '" height="' + ph + '" fill="transparent" class="mch-hit" data-mch-chart="' + cid + '" data-mch-idx="' + idx + '"/>' +
      "</g>";
    }).join("");

    var legendBtns = SERIES.map(function (s) {
      var off = !!ovHidden[s.key];
      return '<button type="button" class="mch-lg-btn' + (off ? " is-off" : "") + '" data-mov-toggle="' + s.key + '" aria-pressed="' + (!off) + '">' +
        '<i class="mch-ln" style="background:' + s.color + '"></i>' + esc(s.label) + "</button>";
    }).join("");

    var svg = '<svg class="mch-svg" viewBox="0 0 ' + W + ' ' + Hh + '" role="img" aria-label="美国利率、通胀与失业率同屏联动趋势图">' +
      svgGridLines(bnd.lo, bnd.hi, Lp, Rp, Tp, Bp, 5, function (v) { return v.toFixed(1) + "%"; }) +
      '<line x1="' + Lp + '" x2="' + Rp + '" y1="' + y2.toFixed(1) + '" y2="' + y2.toFixed(1) + '" stroke="var(--pos)" stroke-width="1.2" stroke-dasharray="5,4"/>' +
      '<text x="' + (Rp - 4) + '" y="' + (y2 - 5).toFixed(1) + '" text-anchor="end" fill="var(--pos)" font-size="10.5">2.0% 通胀目标</text>' +
      '<line class="mch-cross" x1="' + x(matrix.length - 1).toFixed(1) + '" x2="' + x(matrix.length - 1).toFixed(1) + '" y1="' + Tp + '" y2="' + Bp + '" stroke="var(--border-strong)" stroke-width="1" stroke-dasharray="3,2"/>' +
      lines + ptsHtml +
      svgXLabels(matrix, x, Bp, 10) +
    "</svg>";

    return '<div class="mch-card mov-combo" data-mch-box="' + cid + '">' +
      '<div class="mch-head">' +
        '<div class="mch-title"><b>利率 · 通胀 · 就业同屏联动</b><span class="muted small">点击图例可切换显隐；实际利率 = 利率中枢 − 核心 PCE 同比</span></div>' +
        '<div class="mch-legend-btns" role="group" aria-label="切换指标曲线">' + legendBtns + "</div>" +
      "</div>" +
      '<div class="mch-readout" data-mch-readout>' + renderReadoutHtml(cfg, matrix.length - 1) + "</div>" +
      '<div class="mch-svg-wrap">' + svg + "</div>" +
    "</div>";
  }

  function renderLatestFomcDiffTeaser() {
    var fomc = ovCache.fomc;
    if (!fomc || !Array.isArray(fomc.meetings)) return "";
    var held = fomc.meetings.filter(function (m) {
      return m && m.status === "held" && Array.isArray(m.statementEn) && m.statementEn.length;
    }).slice().sort(function (a, b) {
      return String(a.decisionDate || "").localeCompare(String(b.decisionDate || ""));
    });
    if (held.length < 2) return "";
    var curr = held[held.length - 1];
    var prev = held[held.length - 2];
    var res = diffParagraphs(prev.statementEn, curr.statementEn);
    var changedSnips = res.blocks.filter(function (b) { return b.kind !== "eq"; }).slice(0, 2);

    var snipHtml = changedSnips.map(function (b) {
      var body = b.ops.map(function (o) {
        if (o.type === "ins") return '<ins class="fomc-diff-ins">' + esc(o.text) + "</ins>";
        if (o.type === "del") return '<del class="fomc-diff-del">' + esc(o.text) + "</del>";
        return esc(o.text);
      }).join("");
      return '<p class="mov-diff-p" lang="en">' + body + "</p>";
    }).join("");

    return '<section class="mov-diff-card">' +
      '<div class="mov-diff-hd">' +
        '<div><b>最新 FOMC 声明措辞变动速览</b>' +
          '<span class="muted small"> · ' + esc(curr.decisionDate) + ' 对比 ' + esc(prev.decisionDate) + '</span>' +
          '<span class="fomc-diff-pill is-ins" style="margin-left:8px">+' + res.totalAdded + ' 词</span>' +
          '<span class="fomc-diff-pill is-del" style="margin-left:4px">−' + res.totalRemoved + ' 词</span>' +
        "</div>" +
        '<button type="button" class="btn pf-btn-sm" data-mov-open-diff="' + esc(curr.id) + '">查看完整 Diff 对比 →</button>' +
      "</div>" +
      (snipHtml || '<p class="muted small" style="margin:6px 0 0">两期声明原文无措辞差异。</p>') +
    "</section>";
  }

  function renderMatrixTable(matrix) {
    if (!matrix.length) return "";
    var rows = matrix.slice(-12).reverse();
    return '<section class="mov-matrix-wrap">' +
      '<div class="mov-sec-hd"><b>近 12 个月宏观政策对照矩阵</b><span class="muted small">按数据所属月份对齐；非议息月沿用同期生效目标利率区间</span></div>' +
      '<div class="table-wrap"><table class="mov-table"><thead><tr>' +
        '<th>所属月份</th><th>CPI 同比 / 核心</th><th>PCE 同比 / 核心</th><th>非农新增</th><th>失业率</th><th>生效利率区间</th><th>实际利率</th>' +
      "</tr></thead><tbody>" +
      rows.map(function (r) {
        var realCls = isNum(r.realRate) ? (r.realRate >= 0.5 ? "up" : r.realRate < 0 ? "down" : "") : "";
        return "<tr>" +
          "<td><b>" + esc(r.zhLabel) + "</b></td>" +
          "<td>" + esc(fmtPct(r.cpiYoy, 1, false)) + ' <span class="muted small">/ ' + esc(fmtPct(r.cpiCoreYoy, 1, false)) + "</span></td>" +
          "<td>" + esc(fmtPct(r.pceYoy, 1, false)) + ' <span class="muted small">/ <b>' + esc(fmtPct(r.pceCoreYoy, 1, false)) + "</b></span></td>" +
          "<td>" + esc(fmtK(r.nfpK)) + (isNum(r.nfpRevK) && isNum(r.nfpK) && Math.abs(r.nfpRevK - r.nfpK) >= 0.5 ? ' <span class="muted small">(修 ' + esc(fmtK(r.nfpRevK)) + ")</span>" : "") + "</td>" +
          "<td>" + esc(fmtPct(r.unemployment, 1, false)) + "</td>" +
          "<td>" + esc(r.fedRange || "—") + "</td>" +
          '<td class="' + realCls + '">' + esc(fmtPct(r.realRate, 2, true)) + "</td>" +
        "</tr>";
      }).join("") +
      "</tbody></table></div>" +
    "</section>";
  }

  function paintOverview(box) {
    var matrix = buildMacroMatrix(ovCache.fomc, ovCache.nfp, ovCache.cpi, ovCache.pce);
    var warn = ovCache.failed && ovCache.failed.length
      ? '<div class="stale-banner">部分宏观数据源加载失败（' + esc(ovCache.failed.join("、")) + "），当前仅展示已成功加载的指标。</div>"
      : "";
    box.innerHTML = warn +
      renderOverviewKpis() +
      renderOverviewComboChart(matrix) +
      renderLatestFomcDiffTeaser() +
      renderMatrixTable(matrix) +
      '<p class="note fomc-foot">宏观全景聚合自美联储官网（FOMC）、美国劳工统计局（BLS NFP/CPI）与美国经济分析局（BEA PCE）官方数据；点击上方任意卡片可钻取单指标详情与历次原件。</p>';
  }

  // =========================================================================
  // 5. 统一交互事件（悬停读数、点击定位、宏观全景切换）
  // =========================================================================
  function updateChartHover(hitEl) {
    if (!hitEl) return;
    var cid = hitEl.getAttribute("data-mch-chart");
    var idx = Number(hitEl.getAttribute("data-mch-idx"));
    var cfg = chartStore[cid];
    if (!cfg || !isNum(idx)) return;
    var box = hitEl.closest ? hitEl.closest("[data-mch-box]") : null;
    if (!box) return;
    var ro = box.querySelector("[data-mch-readout]");
    if (ro) ro.innerHTML = renderReadoutHtml(cfg, idx);
    var cross = box.querySelector(".mch-cross");
    var ptG = hitEl.closest ? hitEl.closest(".mch-pt") : null;
    if (cross && ptG) {
      var dot = ptG.querySelector("circle");
      var rect = ptG.querySelector("rect:not(.mch-hit)");
      var cx = dot ? dot.getAttribute("cx") : (rect ? String(Number(rect.getAttribute("x")) + Number(rect.getAttribute("width")) / 2) : null);
      if (cx) { cross.setAttribute("x1", cx); cross.setAttribute("x2", cx); }
    }
  }

  if (typeof document !== "undefined" && document.addEventListener) {
    document.addEventListener("pointermove", function (e) {
      var hit = e.target && e.target.closest ? e.target.closest(".mch-hit[data-mch-chart]") : null;
      if (hit) updateChartHover(hit);
    });
    document.addEventListener("mouseover", function (e) {
      var hit = e.target && e.target.closest ? e.target.closest(".mch-hit[data-mch-chart]") : null;
      if (hit) updateChartHover(hit);
    });
    document.addEventListener("click", function (e) {
      var hit = e.target && e.target.closest ? e.target.closest(".mch-hit[data-mch-chart]") : null;
      if (hit) {
        updateChartHover(hit);
        var cid = hit.getAttribute("data-mch-chart");
        var idx = Number(hit.getAttribute("data-mch-idx"));
        var cfg = chartStore[cid];
        if (cfg && cfg.clickAttr && cfg.points && cfg.points[idx] && cfg.points[idx].id) {
          var targetId = cfg.points[idx].id;
          var sel = "[data-" + cfg.clickAttr + "-node=\"" + targetId.replace(/"/g, "") + "\"]";
          var nodeBtn = document.querySelector(sel);
          if (nodeBtn && typeof nodeBtn.click === "function") {
            nodeBtn.click();
          } else {
            var apiMap = { fomc: window.StockFomc, nfp: window.StockNfp, cpi: window.StockCpi, pce: window.StockPce };
            var mod = apiMap[cfg.clickAttr];
            if (mod && typeof mod.open === "function") mod.open(targetId);
          }
        }
        return;
      }

      var subBtn = e.target && e.target.closest ? e.target.closest("[data-mov-sub]") : null;
      if (subBtn) {
        var sub = subBtn.getAttribute("data-mov-sub");
        if (sub && SD && typeof SD.setTab === "function") SD.setTab("macro", sub);
        return;
      }

      var togBtn = e.target && e.target.closest ? e.target.closest("[data-mov-toggle]") : null;
      if (togBtn) {
        var key = togBtn.getAttribute("data-mov-toggle");
        if (key && Object.prototype.hasOwnProperty.call(ovHidden, key)) {
          ovHidden[key] = !ovHidden[key];
          // 防止 4 条全被隐藏
          var anyOn = Object.keys(ovHidden).some(function (k) { return !ovHidden[k]; });
          if (!anyOn) ovHidden[key] = false;
          var box = togBtn.closest ? togBtn.closest("[data-macro-overview]") : document.querySelector("[data-macro-overview]");
          if (box) paintOverview(box);
        }
        return;
      }

      var diffBtn = e.target && e.target.closest ? e.target.closest("[data-mov-open-diff]") : null;
      if (diffBtn) {
        var mid = diffBtn.getAttribute("data-mov-open-diff");
        if (mid && window.StockFomc && typeof window.StockFomc.open === "function") {
          var openNow = function () { window.StockFomc.open(mid, "diff"); };
          if (window.StockFomc.getData && window.StockFomc.getData()) openNow();
          else if (window.StockFomc.reload) window.StockFomc.reload().then(openNow, function () {});
        }
        return;
      }
    });
  }

  // 注册「宏观全景」模块钩子
  var prevMod = H.moduleHtml;
  H.moduleHtml = function (m, s) {
    if (m === "overview") {
      return '<div class="fomc mov" data-macro-overview><p class="muted small" style="margin:0">正在聚合美联储 FOMC、非农、CPI 与 PCE 宏观全景数据…</p></div>';
    }
    return prevMod ? prevMod(m, s) : "";
  };
  var prevAfter = H.afterRender;
  H.afterRender = function (s, info) {
    if (prevAfter) prevAfter(s, info);
    var boxes = typeof document !== "undefined" && document.querySelectorAll ? document.querySelectorAll("[data-macro-overview]") : [];
    if (!boxes.length) return;
    loadOverviewData(false).then(function () {
      for (var i = 0; i < boxes.length; i++) if (boxes[i].isConnected) paintOverview(boxes[i]);
    });
  };

  window.StockMacroCharts = {
    extractFomcSeries: extractFomcSeries,
    extractNfpSeries: extractNfpSeries,
    extractCpiSeries: extractCpiSeries,
    extractPceSeries: extractPceSeries,
    buildMacroMatrix: buildMacroMatrix,
    diffTokens: diffTokens,
    diffParagraphs: diffParagraphs,
    getFomcDiffPlainText: getFomcDiffPlainText,
    renderFomcDiffTab: renderFomcDiffTab,
    renderFomcChartCard: renderFomcChartCard,
    renderNfpChartCard: renderNfpChartCard,
    renderCpiChartCard: renderCpiChartCard,
    renderPceChartCard: renderPceChartCard,
    reloadOverview: function () { ovCache.loaded = false; return loadOverviewData(true); }
  };
})();
