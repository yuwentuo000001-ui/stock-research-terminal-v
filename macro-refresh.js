/* 宏观数据子 Tab 局部刷新：「刷新本页」只触发 GitHub Actions 刷新当前 Tab（scope=fomc/nfp/cpi/pce），
   完成后只重新加载当前 Tab 的数据文件。Token 与「数据刷新中心」共用，仅保存在当前浏览器 localStorage。 */
(function () {
  "use strict";
  var OWNER = "yuwentuo000001-ui", REPO = "stock-research-terminal-v", WF = "update-and-deploy.yml";
  var API = "https://api.github.com/repos/" + OWNER + "/" + REPO;
  var WF_PAGE = "https://github.com/" + OWNER + "/" + REPO + "/actions/workflows/" + WF;
  var LS_TOKEN = "stockdash_gh_pat_v1";
  var LS_STATE = "stockdash_macro_partial_v1";
  var SCOPES = ["fomc", "nfp", "cpi", "pce"];
  var LABELS = { fomc: "美联储 FOMC", nfp: "美国非农 NFP", cpi: "美国通胀 CPI", pce: "美国通胀 PCE" };
  var SRC = { fomc: "美联储官网", nfp: "美国劳工统计局 BLS", cpi: "美国劳工统计局 BLS", pce: "美国经济分析局 BEA" };
  var MODS = { fomc: "StockFomc", nfp: "StockNfp", cpi: "StockCpi", pce: "StockPce" };
  var POLL_MS = 8000, FIND_TIMEOUT_MS = 120000, API_TIMEOUT_MS = 12000;

  // st: { scope, phase: dispatching|finding|running|reloading|done|failed|error, dispatchedAt, runId, run, jobs, before, attached, attachedScope, result, msg }
  var st = null;
  // [FIX-H7] 统一管理 pollTimer 与 reloadTimer，防止 visibilitychange 或重试产生双轮询链/悬挂回调
  var pollTimer = null, reloadTimer = null, busy = false, pollingInFlight = false;

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  // [FIX-H8] 校验外部链接协议（仅允许 http/https），防止非安全 URL 拼入 href
  function safeUrl(u) { return window.StockDash && window.StockDash.safeUrl ? window.StockDash.safeUrl(u) : (/^https?:\/\//i.test(String(u || "")) ? String(u) : "#"); }
  function getToken() { try { return (localStorage.getItem(LS_TOKEN) || "").trim(); } catch (e) { return ""; } }
  function emitRefreshState() {
    try {
      if (typeof CustomEvent === "function" && document && typeof document.dispatchEvent === "function") {
        document.dispatchEvent(new CustomEvent("stockdash:refreshstate", {
          detail: { source: "macro", scope: st ? st.scope : null, phase: st ? st.phase : "idle", runId: st ? st.runId : null }
        }));
      }
    } catch (e) {}
  }
  function save() {
    try {
      if (st && (st.phase === "finding" || st.phase === "running" || st.phase === "dispatching")) {
        localStorage.setItem(LS_STATE, JSON.stringify({ scope: st.scope, phase: st.phase, dispatchedAt: st.dispatchedAt, prevMaxRunId: st.prevMaxRunId || 0, runId: st.runId, before: st.before, attached: st.attached, attachedScope: st.attachedScope }));
      } else localStorage.removeItem(LS_STATE);
    } catch (e) {}
    emitRefreshState();
  }
  function fmtBj(iso) {
    if (!iso) return "—";
    if (window.StockDash && window.StockDash.fmtBjTime) {
      var s = window.StockDash.fmtBjTime(iso);
      return /^\d{4}-\d{2}-\d{2}\s/.test(s) ? s + "（北京时间）" : esc(s);
    }
    var d = new Date(iso);
    if (isNaN(d.getTime())) return esc(iso);
    try { return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(d).replace(/\//g, "-") + "（北京时间）"; }
    catch (e) { return esc(iso); }
  }
  function fmtDur(ms) {
    if (!(ms >= 0)) return "—";
    var s = Math.floor(ms / 1000), m = Math.floor(s / 60); s = s % 60;
    return m > 0 ? m + " 分 " + (s < 10 ? "0" : "") + s + " 秒" : s + " 秒";
  }
  function isActive(run) { return !!run && run.status !== "completed"; }
  function runScope(run) {
    var t = run && (run.display_title || run.name) || "";
    var m = /scope=([a-z]+)/.exec(t);
    if (m) return m[1];
    if (run && run.event === "push") return "push";
    return "all"; // 旧的手动 / 定时运行都是全量
  }
  function scopeZh(sc) {
    if (sc === "all") return "全量刷新";
    if (sc === "macro") return "全部宏观并发刷新";
    if (sc === "quick") return "极速核心股刷新";
    if (sc === "push") return "代码推送部署";
    return LABELS[sc] ? "「" + LABELS[sc] + "」局部刷新" : sc;
  }
  function statusZh(run) {
    if (!run) return "—";
    if (run.status === "queued" || run.status === "waiting" || run.status === "pending" || run.status === "requested") return "排队中";
    if (run.status === "in_progress") return "运行中";
    if (run.status === "completed") return { success: "成功", failure: "失败", cancelled: "已取消", timed_out: "超时", skipped: "已跳过" }[run.conclusion] || run.conclusion || "已完成";
    return run.status;
  }
  function headers() {
    var h = { "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
    var t = getToken(); if (t) h["Authorization"] = "Bearer " + t;
    return h;
  }
  function fetchWithTimeout(url, init, timeoutMs) {
    var ms = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : API_TIMEOUT_MS;
    var reqInit = Object.assign({}, init || {});
    if (window.AbortSignal && typeof window.AbortSignal.timeout === "function") {
      reqInit.signal = window.AbortSignal.timeout(ms);
      return fetch(url, reqInit);
    }
    var ctrl = typeof AbortController === "function" ? new AbortController() : null;
    if (ctrl) reqInit.signal = ctrl.signal;
    var timer = null, settled = false;
    function clear() { settled = true; if (timer) { clearTimeout(timer); timer = null; } }
    return new Promise(function (resolve, reject) {
      Promise.resolve(fetch(url, reqInit)).then(function (r) {
        if (settled) return;
        clear();
        resolve(r);
      }, function (e) {
        if (settled) return;
        clear();
        reject(e);
      });
      Promise.resolve().then(function () {}).then(function () {
        if (settled) return;
        timer = setTimeout(function () {
          if (settled) return;
          settled = true;
          if (ctrl) ctrl.abort();
          reject(new Error("请求超时（" + Math.round(ms / 1000) + " 秒）"));
        }, ms);
      });
    });
  }
  function api(path, opts) {
    opts = opts || {};
    var init = { method: opts.method || "GET", headers: headers(), cache: "no-store", mode: "cors" };
    if (opts.body) { init.body = JSON.stringify(opts.body); init.headers["Content-Type"] = "application/json"; }
    return fetchWithTimeout(API + path, init, opts.timeoutMs || API_TIMEOUT_MS).then(function (r) {
      return r.text().then(function (txt) {
        var data = null; try { data = txt ? JSON.parse(txt) : null; } catch (e) {}
        return { status: r.status, ok: r.ok, data: data, remaining: r.headers && r.headers.get ? r.headers.get("x-ratelimit-remaining") : null };
      });
    });
  }
  function errText(res) {
    var msg = res && res.data && res.data.message ? String(res.data.message) : "";
    if (!res || res.status === 0) return "网络请求失败或超时，请检查网络连接后重试。";
    if (res.status === 401) return "GitHub 返回 401：Token 无效或已过期，请在「数据刷新中心」重新保存 Token。";
    if (res.status === 403) {
      if (/rate limit/i.test(msg) || res.remaining === "0") return "GitHub 返回 403：接口请求次数已达上限，请稍后再试。";
      return "GitHub 返回 403：Token 权限不足。请确认该 Token 已选择本仓库并开启 Actions: Read and write 权限。";
    }
    if (res.status === 404) return "GitHub 返回 404：找不到刷新工作流，或 Token 没有访问本仓库的权限。";
    if (res.status === 422) return "GitHub 返回 422：触发请求被拒绝。" + (msg ? "详情：" + msg : "");
    return "GitHub 返回 " + res.status + (msg ? "：" + msg : "") + "。";
  }
  function fetchRuns() {
    return api("/actions/workflows/" + WF + "/runs?per_page=8").then(function (res) { return res.ok ? (res.data && res.data.workflow_runs) || [] : null; }, function () { return null; });
  }
  function fetchRun(id) {
    return api("/actions/runs/" + id).then(function (res) {
      return res;
    }, function () {
      return { status: 0, ok: false, data: null, remaining: null };
    });
  }
  function fetchJobs(id) { return api("/actions/runs/" + id + "/jobs?per_page=20").then(function (res) { return res.ok ? (res.data && res.data.jobs) || [] : null; }, function () { return null; }); }

  function fetchDataFile(scope) {
    return fetchWithTimeout("data/" + scope + ".json?_r=" + Date.now(), { cache: "reload" }, API_TIMEOUT_MS).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
  }
  function snapshot(scope) {
    return fetchDataFile(scope).then(function (d) { return { updatedAt: d.updatedAt || null, stale: d.stale === true, lastError: d.lastError || null }; }, function () { return null; });
  }

  var MAX_POLL_FAILS = 5;
  var MAX_RUN_MS = 35 * 60 * 1000;

  // ------------------------------------------------------------ polling
  function stopPoll() {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    if (reloadTimer) { clearTimeout(reloadTimer); reloadTimer = null; }
    pollingInFlight = false;
  }
  function schedulePoll(delayMs) {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    if (!st || (st.phase !== "finding" && st.phase !== "running")) return;
    pollTimer = setTimeout(poll, typeof delayMs === "number" ? delayMs : (st.phase === "finding" ? 4000 : POLL_MS));
  }
  function poll() {
    pollTimer = null;
    if (!st || pollingInFlight) return;
    if (st.phase === "finding") {
      pollingInFlight = true;
      fetchRuns().then(function (runs) {
        pollingInFlight = false;
        if (!st || st.phase !== "finding") return;
        // [FIX-H7] 原先仅按本地时间 dispatchedAt - 60000 匹配，本机时钟快或 60s 内有旧任务会误匹配；优先按 prevMaxRunId 过滤新任务
        var list = runs || [];
        var minId = st.prevMaxRunId || 0;
        var isNew = function (r) {
          if (minId > 0) return Number(r.id) > minId;
          return new Date(r.created_at).getTime() >= (st.dispatchedAt - 60000) && r.status !== "completed";
        };
        var found = list.filter(function (r) { return r.event === "workflow_dispatch" && isNew(r) && runScope(r) === st.scope; })[0];
        if (!found) found = list.filter(function (r) { return r.event === "workflow_dispatch" && isNew(r); })[0];
        if (found) {
          st.runId = found.id; st.run = found; st.attachedScope = runScope(found); st.pollFails = 0;
          if (found.status === "completed") { finish(found); return; }
          st.phase = "running";
          save();
          updateJobs();
          return;
        } else if (Date.now() - st.dispatchedAt > FIND_TIMEOUT_MS) {
          st.phase = "error";
          st.msg = "刷新请求已提交，但暂未在 GitHub Actions 列表中看到新任务，无法确认是否开始。请稍后前往 GitHub Actions 查看。本页数据未改变。";
          save();
        }
        render(); schedulePoll();
      });
      return;
    }
    if (st.phase === "running" && st.runId) {
      var startedAt = st.run ? new Date(st.run.run_started_at || st.run.created_at).getTime() : (st.dispatchedAt || Date.now());
      if (isFinite(startedAt) && Date.now() - startedAt > MAX_RUN_MS) {
        stopPoll();
        st.phase = "error";
        st.msg = "后台任务跟踪已超过 35 分钟，已停止自动轮询。可点击下方链接在 GitHub Actions 查看状态，或重新发起刷新。";
        save(); render();
        return;
      }
      pollingInFlight = true;
      fetchRun(st.runId).then(function (res) {
        pollingInFlight = false;
        if (!st || st.phase !== "running") return;
        if (!res || !res.ok || !res.data) {
          var code = res ? res.status : 0;
          if (code === 401 || code === 404 || code === 403) {
            stopPoll();
            st.phase = "error";
            st.msg = "跟踪刷新进度中断：" + errText(res);
            save(); render();
            return;
          }
          st.pollFails = (st.pollFails || 0) + 1;
          if (st.pollFails >= MAX_POLL_FAILS) {
            stopPoll();
            st.phase = "error";
            st.msg = "连续 " + MAX_POLL_FAILS + " 次查询后台任务进度失败（" + errText(res) + "），已停止轮询。本页数据未改变。";
            save(); render();
            return;
          }
          render(); schedulePoll();
          return;
        }
        st.pollFails = 0;
        var run = res.data;
        st.run = run; st.attachedScope = runScope(run);
        if (run.status === "completed") { finish(run); return; }
        updateJobs();
      });
    }
  }
  function updateJobs() {
    if (!st || !st.runId) { render(); schedulePoll(); return; }
    pollingInFlight = true;
    fetchJobs(st.runId).then(function (j) { pollingInFlight = false; if (st && j) st.jobs = j; render(); schedulePoll(); });
  }

  function finish(run) {
    stopPoll();
    st.run = run;
    var ok = run.conclusion === "success";
    var rScope = runScope(run);
    if (!ok) {
      st.phase = "failed";
      st.deployOnly = false;
      st.msg = "本次任务结果为「" + statusZh(run) + "」。失败时会保留上一次的数据文件，本页仍显示原有数据。";
      // [FIX-H7] 原先在改写终态前调用 save() 导致 localStorage 永不清理、刷新页面反复重放已完成任务；改为进入终态后再 save() 清除
      save();
      render();
      // 区分「数据已更新但部署失败」：update-data 成功、deploy-pages 失败
      fetchJobs(run.id).then(function (list) {
        if (!st || st.run !== run || st.phase !== "failed" || !list) return;
        var upd = list.filter(function (j) { return /update-data/.test(j.name); })[0];
        var dep = list.filter(function (j) { return /deploy/.test(j.name); })[0];
        if (upd && upd.conclusion === "success" && dep && dep.status === "completed" && dep.conclusion === "failure") {
          st.deployOnly = true;
          var rs = runScope(run);
          var what = rs === st.scope ? "「" + LABELS[st.scope] + "」的新数据" : (rs === "all" ? "全量刷新的新数据" : rs === "macro" ? "全部宏观刷新的新数据" : "本次任务更新的数据");
          st.msg = what + "已经更新并提交到仓库，但部署到 GitHub Pages 失败，还没有发布到线上，线上仍是上一版。不需要重新抓取数据：可在顶栏「刷新数据」打开的「数据刷新中心」点击「只重新部署」，只重跑失败的部署任务。";
          render();
        }
      });
      return;
    }
    if (rScope !== "all" && rScope !== "macro" && rScope !== st.scope) {
      // 跟随的是另一个范围的任务（例如其他 Tab 的局部刷新或代码推送），本 Tab 的数据不会因此更新
      st.phase = "done";
      st.result = { other: true, runScope: rScope };
      save();
      render();
      return;
    }
    st.phase = "reloading";
    save();
    render();
    var scope = st.scope, before = st.before, runId = run.id;
    // 部署刚完成时 CDN 可能仍有短暂缓存，最多重试几次直到文件变化或确认仍是缓存
    var tries = 0;
    function attempt() {
      reloadTimer = null;
      tries++;
      snapshot(scope).then(function (after) {
        if (!st || st.phase !== "reloading" || st.scope !== scope || (st.run && st.run.id !== runId)) return;
        var changed = after && (!before || after.updatedAt !== before.updatedAt || after.stale !== before.stale || (after.lastError || "") !== (before.lastError || ""));
        if (after && !changed && tries < 4) { reloadTimer = setTimeout(attempt, 6000); return; }
        st.phase = "done";
        st.result = { after: after, before: before, changed: !!changed, loaded: !!after };
        save();
        reloadModule(scope);
      });
    }
    attempt();
  }

  function reloadModule(scope) {
    if (window.StockDash && typeof window.StockDash.invalidateJsonCache === "function") {
      window.StockDash.invalidateJsonCache("data/" + scope + ".json");
    }
    var mod = window[MODS[scope]];
    var p = mod && typeof mod.reload === "function" ? mod.reload() : Promise.resolve();
    p.catch(function () {}).then(function () {
      // 只重绘：若用户仍停在该宏观 Tab 则原地更新；若已切走，不改变当前页面
      if (window.StockDash && typeof window.StockDash.render === "function") {
        var y = window.scrollY;
        window.StockDash.render();
        try { window.scrollTo(0, y); } catch (e) {}
      }
      // 顶栏缓存汇总提示同步更新
      var staleNow = null;
      try { var gd = mod && mod.getData && mod.getData(); if (gd) staleNow = gd.stale === true; } catch (e) {}
      try { document.dispatchEvent(new CustomEvent("stockdash:macroreloaded", { detail: { scope: scope, stale: staleNow } })); } catch (e) {}
      render();
    });
  }

  // ------------------------------------------------------------ actions
  function start(scope) {
    if (SCOPES.indexOf(scope) < 0) return;
    if (busy) return;
    if (st && (st.phase === "dispatching" || st.phase === "finding" || st.phase === "running" || st.phase === "reloading")) { render(); return; }
    if (!getToken()) {
      st = { scope: scope, phase: "notoken" };
      render();
      return;
    }
    busy = true;
    st = { scope: scope, phase: "dispatching" };
    render();
    Promise.all([fetchRuns(), snapshot(scope)]).then(function (rr) {
      var runs = rr[0];
      if (!st || st.scope !== scope) { busy = false; return; }
      st.before = rr[1];
      if (!runs) {
        busy = false;
        st.phase = "error"; st.msg = "暂时无法读取 GitHub Actions 运行状态，为避免重复触发，本次没有提交刷新请求。请稍后重试。本页数据未改变。";
        save();
        render(); return;
      }
      var active = (runs || []).filter(isActive)[0];
      if (active) {
        busy = false;
        st.attached = true; st.attachedScope = runScope(active);
        st.runId = active.id; st.run = active; st.phase = "running";
        save(); updateJobs();
        return;
      }
      var prevMaxId = (runs || []).reduce(function (mx, r) { var id = Number(r && r.id) || 0; return id > mx ? id : mx; }, 0);
      return api("/actions/workflows/" + WF + "/dispatches", { method: "POST", body: { ref: "main", inputs: { scope: scope } } }).then(function (res) {
        busy = false;
        if (!st) return;
        if (res.status === 204 || res.ok) {
          st.phase = "finding"; st.dispatchedAt = Date.now(); st.prevMaxRunId = prevMaxId; st.runId = null; st.run = null; st.jobs = null;
          save(); render();
          // [FIX-H7] 纳入 schedulePoll 管理，避免未保存 timer ID 导致双轮询链
          schedulePoll(2500);
        } else {
          st.phase = "error"; st.msg = errText(res) + " 本次没有刷新，本页数据未改变。";
          save(); render();
        }
      }, function () { busy = false; if (st) { st.phase = "error"; st.msg = "网络请求失败，未能提交刷新请求，本页数据未改变。"; save(); render(); } });
    }).catch(function () {
      // [FIX-H7] 兜底释放 busy，防止异常导致按钮永久锁死
      busy = false;
      if (st && st.phase === "dispatching") {
        st.phase = "error"; st.msg = "刷新状态检查出现异常，本页数据未改变。";
        save(); render();
      }
    });
  }

  function openCenter() {
    var b = document.getElementById("refresh-open");
    if (b) b.click();
  }

  // ------------------------------------------------------------ render
  function progressBlock() {
    var run = st.run;
    var jobs = st.jobs || [];
    var cur = null, done = 0, total = 0;
    jobs.forEach(function (j) { (j.steps || []).forEach(function (s) { if (s.status !== "skipped") total++; if (s.status === "completed" && s.conclusion !== "skipped") done++; if (!cur && s.status === "in_progress") cur = s.name; }); });
    var started = run ? new Date(run.run_started_at || run.created_at).getTime() : (st.dispatchedAt || Date.now());
    var pct = total ? Math.max(4, Math.min(96, Math.round(done / total * 100))) : 4;
    var title;
    if (st.phase === "dispatching") title = "正在检查是否已有刷新任务…";
    else if (st.phase === "finding") title = "已提交，等待 GitHub 创建任务（排队）…";
    else if (st.phase === "reloading") title = "后台任务已完成，正在重新加载本页数据…";
    else if (run && run.status !== "in_progress") title = "排队中，等待 GitHub 分配运行环境…";
    else title = "刷新任务运行中";
    var h = '<div class="mp-progress" data-phase="' + esc(st.phase) + '">';
    h += '<div class="mp-progress-head"><b>' + esc(title) + '</b>' + (run ? '<a href="' + esc(safeUrl(run.html_url)) + '" target="_blank" rel="noopener noreferrer">Run #' + esc(run.run_number || "") + ' ↗</a>' : "") + '</div>';
    h += '<div class="rf-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '"><div class="rf-bar-fill rf-anim" style="width:' + pct + '%"></div></div>';
    if (st.attached) h += '<p class="mp-line">已有刷新任务在运行（' + esc(scopeZh(st.attachedScope)) + '），未重复触发，下方为它的实时进度。</p>';
    else h += '<p class="mp-line">本次只刷新「' + esc(LABELS[st.scope]) + '」，其他宏观 Tab 与行情数据不会被更新。</p>';
    if (st.phase === "running") {
      h += '<div class="mp-meta"><span>状态：' + esc(statusZh(run)) + '</span><span>正在执行：' + esc(cur || "步骤切换中…") + '</span><span>已耗时：' + fmtDur(Date.now() - started) + '</span></div>';
    }
    if (st.phase === "finding" || st.phase === "running") {
      h += '<div class="mp-actions"><button type="button" class="btn" data-mp="dismiss">停止跟踪</button></div>';
    }
    h += '</div>';
    return h;
  }

  function doneBlock() {
    var res = st.result || {}, run = st.run;
    var h = '<div class="mp-result" data-phase="done">';
    if (res.other) {
      h += '<p class="mp-line"><b>刚才运行的是' + esc(scopeZh(res.runScope)) + '，已结束。</b>它不会更新「' + esc(LABELS[st.scope]) + '」，本页数据未重新加载。如需更新本页，请再点「刷新本页」。</p>';
    } else if (!res.loaded) {
      h += '<p class="mp-line mp-warn"><b>后台任务已完成，但重新加载本页数据文件失败。</b>当前仍显示之前的数据，可稍后再点「刷新本页」或刷新页面。</p>';
    } else {
      var a = res.after;
      if (a.stale) {
        h += '<p class="mp-line mp-warn"><b>刷新任务已完成，但「' + esc(LABELS[st.scope]) + '」本次未能获取到最新官方数据，继续沿用缓存（非最新）。</b>' +
          (a.lastError ? "原因：" + esc(a.lastError) + "。" : "") + '</p>';
      } else if (res.changed) {
        h += '<p class="mp-line mp-ok"><b>「' + esc(LABELS[st.scope]) + '」已刷新并部署。</b>本页数据已重新加载。</p>';
      } else {
        h += '<p class="mp-line mp-ok"><b>「' + esc(LABELS[st.scope]) + '」刷新任务已完成。</b>线上文件与刷新前一致（数据无变化，或部署尚未生效），本页已重新加载该文件。</p>';
      }
      h += '<p class="mp-line mp-sub">数据文件更新时间：' + fmtBj(a.updatedAt) + ' · 来源：' + esc(SRC[st.scope]) + (a.stale ? ' · <span class="mp-warn">沿用缓存</span>' : "") + '</p>';
    }
    h += '<div class="mp-actions">' + (run ? '<a class="btn" href="' + esc(safeUrl(run.html_url)) + '" target="_blank" rel="noopener noreferrer">查看本次运行 ↗</a>' : "") + '<button type="button" class="btn" data-mp="dismiss">知道了</button></div>';
    h += '</div>';
    return h;
  }

  function html(scope) {
    var running = st && (st.phase === "dispatching" || st.phase === "finding" || st.phase === "running" || st.phase === "reloading");
    var h = '<div class="mp-bar">';
    h += '<button type="button" class="btn mp-btn" data-mp="refresh" data-scope="' + esc(scope) + '"' + (running ? " disabled" : "") + '>↻ 刷新本页</button>';
    h += '<span class="mp-desc">只重新抓取「' + esc(LABELS[scope]) + '」，不影响其他 3 个宏观 Tab</span>';
    h += '</div>';
    if (!st) return h;
    var mine = st.scope === scope;
    if (running) {
      if (mine) h += progressBlock();
      else h += '<p class="mp-line mp-sub">「' + esc(LABELS[st.scope]) + '」的刷新任务' + (st.attached ? "（跟随已有的" + esc(scopeZh(st.attachedScope)) + "）" : "") + '正在进行，完成前暂不能再触发。本页数据不受影响。</p>';
      return h;
    }
    if (!mine) return h;
    if (st.phase === "notoken") {
      h += '<div class="mp-result" data-phase="notoken"><p class="mp-line mp-warn"><b>尚未刷新：</b>本页局部刷新需要先配置 GitHub Token。请点顶栏「刷新数据」打开「数据刷新中心」，在「GitHub Token 本地安全配置」中保存 Token 后再回来点击。</p>' +
        '<div class="mp-actions"><button type="button" class="btn" data-mp="center">打开数据刷新中心</button><a class="btn" href="' + esc(safeUrl(WF_PAGE)) + '" target="_blank" rel="noopener noreferrer">前往 GitHub Actions ↗</a><button type="button" class="btn" data-mp="dismiss">关闭</button></div>' +
        '<p class="mp-line mp-sub">在 GitHub Actions 页面手动运行时，可在 scope 中选择 ' + esc(scope) + '，同样只刷新本页。</p></div>';
    } else if (st.phase === "error" || st.phase === "failed") {
      // [FIX-H8] 原先 st.msg 混存原始 HTML 直接拼入 innerHTML，改为始终纯文本 esc(st.msg) 并校验链接协议
      h += '<div class="mp-result" data-phase="' + esc(st.phase) + '"><p class="mp-line mp-bad"><b>' + (st.phase === "failed" ? (st.deployOnly ? "数据已更新，但部署失败。" : "刷新失败。") : "未能刷新。") + '</b>' + esc(st.msg || "") + '</p>' +
        '<div class="mp-actions">' + (st.run ? '<a class="btn" href="' + esc(safeUrl(st.run.html_url)) + '" target="_blank" rel="noopener noreferrer">查看运行日志 ↗</a>' : '<a class="btn" href="' + esc(safeUrl(WF_PAGE)) + '" target="_blank" rel="noopener noreferrer">前往 GitHub Actions ↗</a>') + '<button type="button" class="btn" data-mp="dismiss">关闭</button></div></div>';
    } else if (st.phase === "done") {
      h += doneBlock();
    }
    return h;
  }

  function render() {
    var box = document.getElementById("macro-partial");
    if (!box) return;
    var scope = box.getAttribute("data-scope");
    if (SCOPES.indexOf(scope) < 0) return;
    box.innerHTML = html(scope);
  }

  var prevAfter = window.StockDashHooks && window.StockDashHooks.afterRender;
  window.StockDashHooks = window.StockDashHooks || {};
  window.StockDashHooks.afterRender = function (s, info) {
    if (prevAfter) prevAfter(s, info);
    render();
  };

  document.addEventListener("click", function (e) {
    var t = e.target.closest && e.target.closest("[data-mp]");
    if (!t) return;
    var a = t.getAttribute("data-mp");
    if (a === "refresh") start(t.getAttribute("data-scope"));
    else if (a === "center") { openCenter(); }
    else if (a === "dismiss") { stopPoll(); st = null; save(); render(); }
  });
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && !pollingInFlight && st && (st.phase === "running" || st.phase === "finding")) { stopPoll(); poll(); }
  });

  // 页面刷新后继续跟踪尚未结束的局部刷新
  (function init() {
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(LS_STATE) || "null"); } catch (e) {}
    if (saved && SCOPES.indexOf(saved.scope) >= 0 && (saved.runId || saved.dispatchedAt)) {
      st = { scope: saved.scope, phase: saved.runId ? "running" : "finding", dispatchedAt: saved.dispatchedAt, prevMaxRunId: saved.prevMaxRunId || 0, runId: saved.runId, before: saved.before, attached: saved.attached, attachedScope: saved.attachedScope };
      if (st.runId) {
        fetchRun(st.runId).then(function (res) {
          if (!st || st.phase !== "running") return;
          var run = res && res.ok ? res.data : null;
          if (run && run.status === "completed") finish(run);
          else if (run) { st.run = run; st.pollFails = 0; updateJobs(); }
          else { st = null; save(); render(); }
        });
      } else if (Date.now() - (st.dispatchedAt || 0) < 20 * 60000) poll();
      else { st = null; save(); }
    }
    render();
  })();

  document.addEventListener("stockdash:refreshstate", function (ev) {
    var d = ev && ev.detail;
    if (!d || d.source !== "center") return;
    if (d.phase === "done" && st && st.attached && st.runId && d.runId && st.runId === d.runId && st.phase === "running") {
      poll();
    }
  });

  window.StockMacroRefresh = {
    getState: function () { return st ? Object.assign({}, st) : null; },
    _fetchWithTimeout: fetchWithTimeout
  };
})();
