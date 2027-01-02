/* 数据刷新中心：页内一键触发 GitHub Actions 全量刷新 + 实时进度 + 本地 Token 配置
   Token 仅保存在当前浏览器 localStorage，绝不写入代码或上传到其它地方。 */
(function () {
  "use strict";
  var OWNER = "yuwentuo000001-ui", REPO = "stock-research-terminal-v", WF = "update-and-deploy.yml";
  var API = "https://api.github.com/repos/" + OWNER + "/" + REPO;
  var WF_PAGE = "https://github.com/" + OWNER + "/" + REPO + "/actions/workflows/" + WF;
  var TOKEN_PAGE = "https://github.com/settings/personal-access-tokens/new";
  var LS_TOKEN = "stockdash_gh_pat_v1";
  var LS_TRACK = "stockdash_refresh_track_v1";
  var POLL_OPEN_MS = 9000, POLL_BG_MS = 20000, FIND_TIMEOUT_MS = 120000;
  var API_TIMEOUT_MS = 12000, MAX_POLL_FAILS = 5, MAX_RUN_MS = 35 * 60 * 1000;

  var btn = document.getElementById("refresh-open");
  if (!btn) return;

  var SCOPE_META = {
    quick: { name: "极速刷新核心股与新闻", short: "极速刷新", eta: "约 40–50 秒", desc: "核心股收盘数据、中文新闻与实时汇率" },
    all:   { name: "全量并发刷新", short: "全量刷新", eta: "约 2–3 分钟", desc: "核心股、全市场名单、SEC 财报、筛选索引与全部宏观" },
    macro: { name: "刷新全部宏观数据", short: "宏观刷新", eta: "约 1 分钟", desc: "FOMC、非农、CPI、PCE 并发更新" },
    fomc:  { name: "单独重刷 FOMC", short: "FOMC 刷新", eta: "约 30 秒", desc: "美联储议息日程与声明" },
    nfp:   { name: "单独重刷非农", short: "非农刷新", eta: "约 45 秒", desc: "美国非农就业报告" },
    cpi:   { name: "单独重刷 CPI", short: "CPI 刷新", eta: "约 30 秒", desc: "美国 CPI 通胀数据" },
    pce:   { name: "单独重刷 PCE", short: "PCE 刷新", eta: "约 30 秒", desc: "美国 PCE 通胀数据" }
  };
  function scopeOf(s) { return SCOPE_META[s] ? s : "all"; }
  function inferScopeFromRun(run) {
    var nm = String((run && (run.display_title || run.name)) || "");
    var m = /scope=([a-z]+)/i.exec(nm);
    if (m && SCOPE_META[m[1].toLowerCase()]) return m[1].toLowerCase();
    return null;
  }
  function activeScope() {
    if (track && track.scope && SCOPE_META[track.scope]) return track.scope;
    var inf = inferScopeFromRun(track && track.run);
    return inf || "all";
  }

  var modal = null, tokenDetails = null, lastFocus = null;
  var latestRun = null;          // 最新一次运行（任意状态）
  var latestErr = "";
  var track = null;              // { id, dispatchedAt, run, scope }
  var phase = "idle";            // idle | dispatching | finding | running | done | failed
  var notice = null;             // { kind: info|ok|warn|err, html }
  var jobs = null;
  var pollTimer = null, tickTimer = null, busy = false, trackSeq = 0;
  var pollFails = 0;
  var liveBusy = false, liveMsg = null;
  var rerunWatch = null;         // 只重新部署：{ id, attempt, since }，等待重跑真正开始
  var tokenMsg = null;

  // ------------------------------------------------------------ utils
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  // [FIX-H8] 校验外部链接协议（仅允许 http/https），并让 setToken() 返回持久化是否成功
  function safeUrl(u) { return window.StockDash && window.StockDash.safeUrl ? window.StockDash.safeUrl(u) : (/^https?:\/\//i.test(String(u || "")) ? String(u) : "#"); }
  function getToken() { try { return (localStorage.getItem(LS_TOKEN) || "").trim(); } catch (e) { return ""; } }
  function setToken(t) { try { if (t) localStorage.setItem(LS_TOKEN, t); else localStorage.removeItem(LS_TOKEN); return true; } catch (e) { return false; } }
  function emitRefreshState() {
    try {
      if (typeof CustomEvent === "function" && document && typeof document.dispatchEvent === "function") {
        document.dispatchEvent(new CustomEvent("stockdash:refreshstate", {
          detail: { source: "center", phase: phase, scope: track ? activeScope() : null, runId: track ? track.id : null }
        }));
      }
    } catch (e) {}
  }
  function saveTrack() {
    try { if (track) localStorage.setItem(LS_TRACK, JSON.stringify({ id: track.id || null, dispatchedAt: track.dispatchedAt || null, scope: track.scope || null, prevMaxRunId: track.prevMaxRunId || null })); else localStorage.removeItem(LS_TRACK); } catch (e) {}
    emitRefreshState();
  }
  function loadTrack() { try { var o = JSON.parse(localStorage.getItem(LS_TRACK) || "null"); return o && (o.id || o.dispatchedAt) ? o : null; } catch (e) { return null; } }
  function fmtBj(iso) {
    if (!iso) return "—";
    if (window.StockDash && window.StockDash.fmtBjTime) {
      var s = window.StockDash.fmtBjTime(iso);
      return /^\d{4}-\d{2}-\d{2}\s/.test(s) ? s + "（北京时间）" : s;
    }
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    try {
      return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(d).replace(/\//g, "-") + "（北京时间）";
    } catch (e) { return String(iso); }
  }
  function fmtDur(ms) {
    if (!(ms >= 0)) return "—";
    var s = Math.floor(ms / 1000), m = Math.floor(s / 60);
    s = s % 60;
    return m > 0 ? m + " 分 " + (s < 10 ? "0" : "") + s + " 秒" : s + " 秒";
  }
  function isActive(run) { return !!run && run.status !== "completed"; }
  function eventZh(ev) { return { schedule: "定时自动", workflow_dispatch: "手动触发", push: "代码推送" }[ev] || ev || ""; }

  function headers(auth) {
    var h = { "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
    var t = getToken();
    if (auth && t) h["Authorization"] = "Bearer " + t;
    return h;
  }
  function fetchWithTimeout(url, init, timeoutMs) {
    var ms = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : API_TIMEOUT_MS;
    var reqInit = Object.assign({}, init || {});
    var ctrl = typeof AbortController === "function" ? new AbortController() : null;
    var timer = null;
    if (ctrl) reqInit.signal = ctrl.signal;
    function clear() { if (timer) { clearTimeout(timer); timer = null; } }
    var timeoutP = new Promise(function (_, rej) {
      timer = setTimeout(function () {
        if (ctrl) ctrl.abort();
        rej(new Error("请求超时（" + Math.round(ms / 1000) + " 秒）"));
      }, ms);
    });
    return Promise.race([fetch(url, reqInit), timeoutP]).then(function (r) { clear(); return r; }, function (e) { clear(); throw e; });
  }
  function api(path, opts) {
    opts = opts || {};
    var init = { method: opts.method || "GET", headers: headers(opts.auth !== false), cache: "no-store", mode: "cors" };
    if (opts.body) { init.body = JSON.stringify(opts.body); init.headers["Content-Type"] = "application/json"; }
    return fetchWithTimeout(API + path, init, opts.timeoutMs || API_TIMEOUT_MS).then(function (r) {
      return r.text().then(function (txt) {
        var data = null;
        try { data = txt ? JSON.parse(txt) : null; } catch (e) {}
        return { status: r.status, ok: r.ok, data: data, remaining: r.headers && r.headers.get ? r.headers.get("x-ratelimit-remaining") : null };
      });
    });
  }
  function errText(res, action) {
    var msg = res && res.data && res.data.message ? String(res.data.message) : "";
    if (!res || res.status === 0) return "网络请求失败或超时，请检查网络连接后重试。";
    if (res.status === 401) return "GitHub 返回 401：Token 无效或已过期，请重新生成并保存 Token。";
    if (res.status === 403) {
      if (/rate limit/i.test(msg) || res.remaining === "0") return "GitHub 返回 403：接口请求次数已达上限，请稍后再试" + (getToken() ? "。" : "（保存 Token 可提高上限）。");
      return "GitHub 返回 403：Token 权限不足，无法" + action + "。请确认该 Token 已选择本仓库并开启 Actions: Read and write 权限。";
    }
    if (res.status === 404) return "GitHub 返回 404：找不到刷新工作流，或 Token 没有访问本仓库的权限。请确认 Token 的仓库访问范围包含 " + REPO + "，并开启 Actions: Read and write。";
    if (res.status === 422) return "GitHub 返回 422：触发请求被拒绝（分支或工作流配置不支持手动触发）。" + (msg ? "详情：" + msg : "");
    return "GitHub 返回 " + res.status + (msg ? "：" + msg : "") + "。";
  }

  // ------------------------------------------------------------ data
  function fetchLatest() {
    return api("/actions/workflows/" + WF + "/runs?per_page=5").then(function (res) {
      if (!res.ok) { latestErr = errText(res, "读取运行记录"); return { ok: false, error: latestErr, runs: null, status: res.status }; }
      latestErr = "";
      var runs = (res.data && res.data.workflow_runs) || [];
      latestRun = runs[0] || null;
      return { ok: true, error: "", runs: runs, status: res.status };
    }, function () {
      latestErr = "网络请求失败或超时，暂时无法读取 GitHub Actions 运行状态。";
      return { ok: false, error: latestErr, runs: null, status: 0 };
    });
  }
  function fetchRunRes(id) {
    return api("/actions/runs/" + id).then(function (res) {
      return res;
    }, function () {
      return { status: 0, ok: false, data: null, remaining: null };
    });
  }
  function fetchRun(id) {
    return fetchRunRes(id).then(function (res) { return res && res.ok ? res.data : null; });
  }
  function fetchJobs(id) {
    return api("/actions/runs/" + id + "/jobs?per_page=20").then(function (res) { return res.ok ? (res.data && res.data.jobs) || [] : null; }, function () { return null; });
  }

  // ------------------------------------------------------------ polling
  var polling = false;
  function stopPoll() { if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; } }
  function tripPollBreaker(kind, htmlMsg) {
    stopPoll();
    polling = false;
    pollFails = 0;
    phase = "idle";
    track = null;
    jobs = null;
    rerunWatch = null;
    notice = { kind: kind || "err", html: htmlMsg };
    saveTrack();
    renderAll();
  }
  function schedulePoll(delayMs) {
    stopPoll();
    if (phase !== "finding" && phase !== "running") return;
    var open = modal && !modal.hidden;
    var ms = typeof delayMs === "number" ? delayMs : (open ? POLL_OPEN_MS : POLL_BG_MS);
    if (typeof delayMs !== "number" && phase === "finding" && open) ms = 4000; // 刚提交后更快找到新建的 Run
    pollTimer = setTimeout(poll, ms);
  }
  function poll() {
    pollTimer = null;
    if (polling) return;
    if (phase === "finding") {
      polling = true;
      fetchLatest().then(function (r) {
        polling = false;
        if (phase !== "finding") return;
        if (!r || !r.ok) {
          var stCode = r ? r.status : 0;
          if (stCode === 401 || stCode === 403 || stCode === 404) {
            tripPollBreaker("err", "跟踪刷新进度中断：" + esc(r.error || errText(r, "读取运行记录")));
            return;
          }
          pollFails++;
          if (pollFails >= MAX_POLL_FAILS) {
            tripPollBreaker("err", "连续 " + MAX_POLL_FAILS + " 次查询刷新任务失败（" + esc((r && r.error) || "网络异常") + "），已停止自动轮询。");
            return;
          }
          renderAll(); schedulePoll();
          return;
        }
        pollFails = 0;
        var runs = r.runs || [];
        var minId = (track && track.prevMaxRunId) || 0;
        var since = track && track.dispatchedAt ? track.dispatchedAt - 60000 : 0;
        var isNew = function (x) {
          if (minId > 0) return Number(x.id) > minId;
          return new Date(x.created_at).getTime() >= since && x.status !== "completed";
        };
        var found = runs.filter(function (x) { return x.event === "workflow_dispatch" && isNew(x); })[0];
        if (!found) found = runs.filter(function (x) { return isActive(x) && isNew(x); })[0];
        if (found) {
          if (notice && notice.kind === "info") notice = null;
          track.id = found.id; track.run = found; saveTrack();
          if (found.status === "completed") finish(found); else { phase = "running"; afterRunUpdate(); }
        } else if (Date.now() - track.dispatchedAt > FIND_TIMEOUT_MS) {
          notice = { kind: "warn", html: "已提交刷新请求，但暂未在 GitHub Actions 列表中看到新任务。请稍后点击「重新检查状态」，或<a href=\"" + WF_PAGE + "\" target=\"_blank\" rel=\"noopener noreferrer\">前往 GitHub Actions 查看 ↗</a>。" };
          phase = "idle"; track = null; saveTrack();
        }
        renderAll(); schedulePoll();
      });
      return;
    }
    if (phase === "running" && track && track.id) {
      var startedAt = track.run ? new Date(track.run.run_started_at || track.run.created_at).getTime() : (track.dispatchedAt || Date.now());
      if (isFinite(startedAt) && Date.now() - startedAt > MAX_RUN_MS) {
        tripPollBreaker("warn", '后台刷新跟踪已超过 35 分钟，已自动停止轮询。可<a href="' + WF_PAGE + '" target="_blank" rel="noopener noreferrer">前往 GitHub Actions 查看 ↗</a>或稍后点击「重新检查状态」。');
        return;
      }
      var mySeq = trackSeq;
      var runId = track.id;
      polling = true;
      fetchRunRes(runId).then(function (res) {
        if (mySeq !== trackSeq || phase !== "running" || !track || track.id !== runId) { polling = false; return; }
        if (!res || !res.ok || !res.data) {
          polling = false;
          var code = res ? res.status : 0;
          if (code === 401 || code === 403 || code === 404) {
            tripPollBreaker("err", "跟踪刷新进度中断：" + esc(errText(res, "查询刷新进度")));
            return;
          }
          pollFails++;
          if (pollFails >= MAX_POLL_FAILS) {
            tripPollBreaker("err", "连续 " + MAX_POLL_FAILS + " 次查询刷新任务进度失败（" + esc(errText(res, "查询刷新进度")) + "），已停止轮询。");
            return;
          }
          renderAll(); schedulePoll();
          return;
        }
        pollFails = 0;
        var run = res.data;
        if (rerunWatch && rerunWatch.id === run.id && run.status === "completed" &&
            (run.run_attempt || 1) <= rerunWatch.attempt && Date.now() - rerunWatch.since < 90000) {
          // 重跑请求刚被接受，GitHub 可能还没把任务状态改回排队中：继续等待，不把上一次的失败当成结果
          polling = false;
          renderAll(); schedulePoll(); return;
        }
        track.run = run; if (latestRun && latestRun.id === run.id) latestRun = run;
        if (run.status === "completed") { polling = false; finish(run); return; }
        rerunWatch = null;
        return fetchJobs(runId).then(function (j) {
          polling = false;
          if (mySeq !== trackSeq || phase !== "running" || !track || track.id !== runId) return;
          if (j) jobs = j;
          renderAll(); schedulePoll();
        });
      });
    }
  }
  function afterRunUpdate() {
    var mySeq = trackSeq;
    var runId = track && track.id;
    if (runId) fetchJobs(runId).then(function (j) {
      if (mySeq !== trackSeq || !track || track.id !== runId) return;
      if (j) jobs = j;
      renderAll();
    });
    renderAll(); schedulePoll();
  }
  // 区分「数据已更新但部署失败」与其它失败：update-data 成功、deploy-pages 失败
  function jobByName(list, re) { return (list || []).filter(function (j) { return re.test(j.name); })[0] || null; }
  function deployOnlyFailed() {
    if (phase !== "failed" || !jobs) return false;
    var upd = jobByName(jobs, /update-data/);
    var dep = jobByName(jobs, /deploy/);
    return !!upd && upd.conclusion === "success" && !!dep && dep.status === "completed" && dep.conclusion === "failure";
  }

  function finish(run) {
    stopPoll();
    var mySeq = ++trackSeq;
    rerunWatch = null;
    if (!track) track = { id: run.id, run: run, scope: inferScopeFromRun(run) || "all" };
    track.run = run;
    var scShort = (SCOPE_META[activeScope()] || SCOPE_META.all).short;
    var ok = run.conclusion === "success";
    try { localStorage.removeItem(LS_TRACK); } catch (e) {}
    fetchLatest().then(renderAll);
    var open = modal && !modal.hidden;
    if (ok) {
      phase = "done";
      fetchJobs(run.id).then(function (j) { if (mySeq !== trackSeq) return; if (j) jobs = j; renderAll(); });
      if (!open) toast(esc(scShort) + "并部署完成！点击顶栏「刷新完成」可重载最新数据。");
      renderAll();
      return;
    }
    // 先读取各任务结果，再决定提示语，避免把「数据已更新、只是部署失败」说成刷新失败
    phase = "checking";
    notice = null;
    renderAll();
    fetchJobs(run.id).then(function (j) {
      if (mySeq !== trackSeq || phase !== "checking") return;
      jobs = j || null;
      phase = "failed";
      var partial = deployOnlyFailed();
      if (!(modal && !modal.hidden)) {
        toast(partial ? "数据已更新并提交，但部署到线上失败，线上仍是上一版。点击顶栏按钮可「只重新部署」。" : esc(scShort) + "未成功（" + esc(run.conclusion || "未知") + "），点击顶栏按钮查看详情。");
      }
      renderAll();
    });
  }

  function startTracking(run, scope) {
    trackSeq++;
    track = { id: run.id, dispatchedAt: null, run: run, scope: scope || inferScopeFromRun(run) || (track && track.scope) || "all" };
    jobs = null;
    if (run.status === "completed") { finish(run); return; }
    phase = "running";
    saveTrack();
    afterRunUpdate();
  }

  // ------------------------------------------------------------ actions
  function runLiveNow() {
    if (liveBusy) return;
    liveBusy = true;
    liveMsg = { kind: "info", text: "正在直连行情接口刷新实时报价并同步最新线上快照…" };
    renderModal();
    var p = window.StockDash && typeof window.StockDash.refreshLiveNow === "function"
      ? window.StockDash.refreshLiveNow()
      : Promise.reject(new Error("当前页面尚未就绪"));
    p.then(function (r) {
      liveBusy = false;
      var sec = r && r.ms ? (r.ms / 1000).toFixed(1) : "0.0";
      var cnt = r && r.liveCount ? r.liveCount : 0;
      liveMsg = {
        kind: "ok",
        text: "✓ 已刷新" + (cnt ? " " + cnt + " 只实时报价" : "实时行情") + (r && r.snapOk ? "并同步最新线上快照" : "") + "（耗时 " + sec + " 秒）"
      };
      renderModal();
    }, function (e) {
      liveBusy = false;
      liveMsg = { kind: "err", text: "实时刷新失败：" + ((e && e.message) || "网络异常，请稍后重试") };
      renderModal();
    });
  }

  function trigger(scope) {
    scope = scopeOf(scope || "quick");
    var meta = SCOPE_META[scope];
    if (busy) return;
    if (!getToken()) {
      notice = { kind: "warn", html: "尚未配置 GitHub Token。请在下方「GitHub Token 本地安全配置」中保存 Token 后再触发「" + esc(meta.name) + "」；也可以<a href=\"" + WF_PAGE + "\" target=\"_blank\" rel=\"noopener noreferrer\">前往 GitHub Actions 手动刷新 ↗</a>。" };
      if (tokenDetails) tokenDetails.open = true;
      renderAll();
      var inp = modal && modal.querySelector("#rf-token"); if (inp) inp.focus();
      return;
    }
    busy = true; phase = "dispatching"; notice = { kind: "info", html: "正在检查是否已有刷新任务…" }; renderAll();
    fetchLatest().then(function (r) {
      if (!r || !r.ok) {
        busy = false; phase = "idle";
        notice = { kind: "err", html: esc((r && r.error) || "无法读取运行状态，已取消提交刷新。") };
        if (r && (r.status === 401 || r.status === 403 || r.status === 404)) { if (tokenDetails) tokenDetails.open = true; }
        renderAll();
        return;
      }
      var active = (r.runs || []).filter(isActive)[0];
      if (active) {
        busy = false;
        notice = { kind: "info", html: "当前已有刷新任务正在运行，已为你展示它的实时进度，未重复触发。" };
        startTracking(active);
        return;
      }
      var prevMaxRunId = (r.runs || []).reduce(function (mx, x) { return Math.max(mx, Number(x && x.id) || 0); }, 0);
      notice = { kind: "info", html: "正在向 GitHub Actions 提交「" + esc(meta.name) + "」（" + esc(meta.eta) + "）…" }; renderAll();
      return api("/actions/workflows/" + WF + "/dispatches", { method: "POST", body: { ref: "main", inputs: { scope: scope } } }).then(function (res) {
        busy = false;
        if (res.status === 204 || res.ok) {
          track = { id: null, dispatchedAt: Date.now(), prevMaxRunId: prevMaxRunId, run: null, scope: scope }; jobs = null;
          phase = "finding"; saveTrack();
          notice = { kind: "info", html: "「" + esc(meta.name) + "」请求已提交，正在等待 GitHub 创建任务…" };
          renderAll();
          schedulePoll(2500);
        } else {
          phase = "idle";
          notice = { kind: "err", html: esc(errText(res, "触发刷新")) };
          if (res.status === 401 || res.status === 403 || res.status === 404) { if (tokenDetails) tokenDetails.open = true; }
          renderAll();
        }
      }, function () { busy = false; phase = "idle"; notice = { kind: "err", html: "网络请求失败，未能提交刷新请求，请检查网络后重试。" }; renderAll(); });
    });
  }

  // 只重新部署：用已保存的 Token 调用 rerun-failed-jobs，只重跑失败的部署任务，不重新抓取数据
  function redeploy() {
    if (busy) return;
    var run = track && track.run;
    if (!run || !deployOnlyFailed()) return;
    var prevScope = activeScope();
    if (!getToken()) {
      notice = { kind: "warn", html: "尚未配置 GitHub Token，无法只重新部署。请在下方「GitHub Token 本地安全配置」中保存 Token 后再试；也可以<a href=\"" + esc(safeUrl(run.html_url)) + "\" target=\"_blank\" rel=\"noopener noreferrer\">前往本次运行页面 ↗</a>，登录 GitHub 后点「Re-run failed jobs」。" };
      if (tokenDetails) tokenDetails.open = true;
      renderAll();
      return;
    }
    busy = true;
    notice = { kind: "info", html: "正在检查是否已有刷新任务…" }; renderAll();
    fetchLatest().then(function (r) {
      if (!r || !r.ok) {
        busy = false;
        notice = { kind: "err", html: esc((r && r.error) || "无法确认是否已有任务在运行，本次没有提交只重新部署。") };
        if (r && (r.status === 401 || r.status === 403 || r.status === 404)) { if (tokenDetails) tokenDetails.open = true; }
        renderAll();
        return;
      }
      var active = (r.runs || []).filter(isActive)[0];
      if (active) {
        busy = false;
        notice = { kind: "info", html: "当前已有任务正在运行，已为你展示它的实时进度，未重复触发重新部署。" };
        startTracking(active);
        return;
      }
      notice = { kind: "info", html: "正在请求只重新部署（只重跑失败的部署任务，不重新抓取数据）…" }; renderAll();
      return api("/actions/runs/" + run.id + "/rerun-failed-jobs", { method: "POST" }).then(function (res) {
        busy = false;
        if (res.status === 201 || res.ok) {
          rerunWatch = { id: run.id, attempt: run.run_attempt || 1, since: Date.now() };
          jobs = null;
          phase = "running";
          track = { id: run.id, dispatchedAt: null, run: run, scope: prevScope };
          saveTrack();
          notice = { kind: "info", html: "已提交「只重新部署」：GitHub 只会重跑失败的部署任务，不会重新抓取数据。部署成功后线上会换成仓库中已提交的最新数据。" };
          renderAll();
          schedulePoll(3000);
        } else {
          notice = { kind: "err", html: "只重新部署未成功。" + esc(errText(res, "重新运行失败的任务")) };
          if (res.status === 401 || res.status === 403 || res.status === 404) { if (tokenDetails) tokenDetails.open = true; }
          renderAll();
        }
      }, function () { busy = false; notice = { kind: "err", html: "网络请求失败，未能提交只重新部署，请检查网络后重试。" }; renderAll(); });
    }, function () { busy = false; notice = { kind: "err", html: "网络请求失败，无法确认是否已有任务在运行，本次没有提交只重新部署。" }; renderAll(); });
  }

  function recheck() {
    notice = null;
    fetchLatest().then(function (r) {
      var runs = r && r.ok ? r.runs : [];
      var active = (runs || []).filter(isActive)[0];
      if (active && (phase === "idle" || phase === "done" || phase === "failed")) { notice = { kind: "info", html: "检测到有刷新任务正在运行，正在展示实时进度。" }; startTracking(active); }
      else if (phase === "running" || phase === "finding") poll();
      renderAll();
    });
  }

  function reloadFresh() {
    var jobsP = [];
    try {
      if (window.caches && caches.keys) jobsP.push(caches.keys().then(function (ks) { return Promise.all(ks.map(function (k) { return caches.delete(k); })); }));
    } catch (e) {}
    Promise.all(jobsP).catch(function () {}).then(function () {
      var u = new URL(location.href);
      u.searchParams.set("_r", String(Date.now()));
      location.replace(u.toString());
    });
  }

  function isValidTokenAscii(v) {
    return /^[\x21-\x7E]+$/.test(String(v || ""));
  }

  function testToken() {
    var inp = modal.querySelector("#rf-token");
    var val = (inp && inp.value.trim()) || getToken();
    if (!val) { tokenMsg = { kind: "warn", text: "请先输入 Token。" }; renderToken(); return; }
    if (!isValidTokenAscii(val)) { tokenMsg = { kind: "err", text: "Token 包含非法空白、换行或非 ASCII 字符，请重新从 GitHub 复制纯英文 Token。" }; renderToken(); return; }
    tokenMsg = { kind: "info", text: "正在测试连接…" }; renderToken();
    var h = { "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "Authorization": "Bearer " + val };
    fetchWithTimeout(API + "/actions/workflows/" + WF, { headers: h, cache: "no-store" }, API_TIMEOUT_MS).then(function (r) {
      if (r.ok) tokenMsg = { kind: "ok", text: "连接成功：Token 可以读取本仓库的 Actions。若触发刷新时提示权限不足，请确认已开启 Actions: Read and write。" };
      else if (r.status === 401) tokenMsg = { kind: "err", text: "401：Token 无效或已过期。" };
      else if (r.status === 403) tokenMsg = { kind: "err", text: "403：Token 权限不足或请求次数受限，请确认已开启 Actions 权限。" };
      else if (r.status === 404) tokenMsg = { kind: "err", text: "404：Token 无法访问本仓库的 Actions，请确认仓库访问范围与 Actions 权限。" };
      else tokenMsg = { kind: "err", text: "GitHub 返回 " + r.status + "。" };
      renderToken();
    }, function () { tokenMsg = { kind: "err", text: "网络请求失败或超时，无法测试连接。" }; renderToken(); });
  }

  // ------------------------------------------------------------ render
  function statusZh(run) {
    if (!run) return "—";
    if (run.status === "queued" || run.status === "waiting" || run.status === "pending" || run.status === "requested") return "排队中";
    if (run.status === "in_progress") return "运行中";
    if (run.status === "completed") return { success: "成功", failure: "失败", cancelled: "已取消", timed_out: "超时", skipped: "已跳过", action_required: "需处理" }[run.conclusion] || run.conclusion || "已完成";
    return run.status;
  }
  function statusCls(run) {
    if (!run) return "";
    if (run.status !== "completed") return "rf-s-run";
    return run.conclusion === "success" ? "rf-s-ok" : "rf-s-bad";
  }

  function stageInfo() {
    var list = jobs || [];
    var upd = list.filter(function (j) { return /update-data/.test(j.name); })[0];
    var dep = list.filter(function (j) { return /deploy/.test(j.name); })[0];
    var stage = "准备中（等待 GitHub 分配运行环境）", stageIdx = 0;
    if (dep && (dep.status === "in_progress" || dep.status === "completed" || dep.status === "queued")) { stage = "部署到 GitHub Pages"; stageIdx = 2; }
    else if (upd) { stage = "拉取最新行情与财报"; stageIdx = 1; }
    var cur = null, done = 0, total = 0;
    list.forEach(function (j) {
      (j.steps || []).forEach(function (s) {
        total++;
        if (s.status === "completed") done++;
        if (!cur && s.status === "in_progress") cur = s.name;
      });
    });
    if (upd && upd.status === "completed" && (!dep || dep.status === "queued")) stage = "数据更新完成，等待部署到 GitHub Pages";
    return { stage: stage, stageIdx: stageIdx, current: cur, done: done, total: total, jobs: list };
  }

  function progressHtml() {
    var run = track && track.run;
    var sc = activeScope();
    var meta = SCOPE_META[sc] || SCOPE_META.all;
    var si = stageInfo();
    var started = run ? new Date(run.run_started_at || run.created_at).getTime() : (track && track.dispatchedAt) || Date.now();
    var endT = run && run.status === "completed" && run.updated_at ? new Date(run.updated_at).getTime() : Date.now();
    var pct;
    if (phase === "done") pct = 100;
    else if (si.total) pct = Math.max(4, Math.min(96, Math.round(si.done / si.total * 100)));
    else pct = 4;
    var title, cls = "";
    if (phase === "finding" || phase === "dispatching") title = "已提交「" + meta.short + "」，等待 GitHub 创建任务…";
    else if (phase === "done") title = meta.short + "并部署完成！";
    else if (phase === "checking") title = "任务已结束，正在确认数据更新与部署结果…";
    else if (phase === "failed" && deployOnlyFailed()) { title = "数据已更新，但部署失败"; cls = " rf-bad"; }
    else if (phase === "failed") { title = meta.short + "未成功：" + statusZh(run); cls = " rf-bad"; }
    else if (run && run.status !== "in_progress") title = "排队中（" + meta.short + "），等待分配运行环境…";
    else title = meta.short + "运行中";
    var h = '<div class="rf-progress' + cls + '" id="rf-progress" data-phase="' + esc(phase) + '">';
    // [FIX-H8] 所有 GitHub API 返回的 run.html_url 均经 safeUrl() 校验协议并补齐 noopener noreferrer
    h += '<div class="rf-progress-head"><b>' + esc(title) + '</b>' + (run ? '<a href="' + esc(safeUrl(run.html_url)) + '" target="_blank" rel="noopener noreferrer">查看本次 Run #' + esc(run.run_number || "") + ' ↗</a>' : "") + '</div>';
    h += '<div class="rf-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '"><div class="rf-bar-fill' + (phase === "running" || phase === "finding" ? " rf-anim" : "") + '" style="width:' + pct + '%"></div></div>';
    if (phase === "running" || phase === "finding") {
      h += '<div class="rf-steps-grid">';
      h += '<div><span class="rf-k">当前阶段</span><span class="rf-v">' + esc(si.stage) + '</span></div>';
      h += '<div><span class="rf-k">正在执行</span><span class="rf-v">' + esc(si.current || (si.stageIdx ? "步骤切换中…" : "等待开始…")) + '</span></div>';
      h += '<div><span class="rf-k">已完成步骤</span><span class="rf-v">' + (si.total ? si.done + " / " + si.total : "—") + '</span></div>';
      h += '<div><span class="rf-k">已耗时</span><span class="rf-v rf-elapsed" data-start="' + started + '">' + fmtDur(Date.now() - started) + '</span></div>';
      h += '</div>';
      if (si.jobs.length) {
        h += '<ol class="rf-joblist">';
        si.jobs.forEach(function (j) {
          var nm = /update-data/.test(j.name) ? "拉取最新数据（" + meta.short + "）" : (/deploy/.test(j.name) ? "部署到 GitHub Pages" : j.name);
          h += '<li class="' + (j.status === "completed" ? (j.conclusion === "success" ? "ok" : "bad") : (j.status === "in_progress" ? "run" : "")) + '">' + esc(nm) + ' · ' + esc(statusZh(j)) + '</li>';
        });
        h += '</ol>';
      }
      h += '<p class="rf-hint">' + esc(meta.name) + "预计需要 " + esc(meta.eta) + "。关闭弹窗不影响后台任务，顶栏按钮会继续显示「刷新中…」。</p>";
    }
    if (phase === "done") {
      h += '<p class="rf-done-text">GitHub Actions 已完成「' + esc(meta.name) + '」并部署到线上（耗时 ' + fmtDur(endT - started) + '）。点击下方按钮即可加载最新数据。</p>';
      h += '<div class="rf-row"><button type="button" class="btn em-btn-primary" data-rf="reload">重载最新数据</button></div>';
    }
    if (phase === "failed" && deployOnlyFailed()) {
      h += '<ul class="rf-joblist rf-result-list">';
      h += '<li class="ok">数据更新（update-data）· 成功：新数据已提交到仓库</li>';
      h += '<li class="bad">部署到 GitHub Pages（deploy-pages）· 失败：线上尚未换成新数据</li>';
      h += '</ul>';
      h += '<p class="rf-done-text"><b>数据已经更新并提交到仓库，但还没有发布到线上，线上仍是上一版。</b>不需要重新抓取全部数据，点击「只重新部署」即可把仓库里已提交的最新数据发布上线（只重跑失败的部署任务）。</p>';
      h += '<div class="rf-row"><button type="button" class="btn em-btn-primary" data-rf="redeploy">只重新部署</button>' + (run ? '<a class="btn" href="' + esc(safeUrl(run.html_url)) + '" target="_blank" rel="noopener noreferrer">查看失败日志 ↗</a>' : "") + '<button type="button" class="btn" data-rf="reset">返回</button></div>';
      if (!getToken()) h += '<p class="rf-hint">「只重新部署」需要先在下方「GitHub Token 本地安全配置」中保存 Token。</p>';
    } else if (phase === "failed") {
      h += '<p class="rf-done-text">本次任务结果为「' + esc(statusZh(run)) + '」。失败的数据步骤通常会保留上一次的数据，可打开日志查看原因，或稍后重新触发。</p>';
      h += '<div class="rf-row">' + (run ? '<a class="btn" href="' + esc(safeUrl(run.html_url)) + '" target="_blank" rel="noopener noreferrer">查看失败日志 ↗</a>' : "") + '<button type="button" class="btn" data-rf="reset">返回</button></div>';
    }
    h += '</div>';
    return h;
  }

  function renderStatus() {
    var box = modal.querySelector("#rf-status");
    if (!box) return;
    var badge = document.getElementById("updated-badge");
    var badgeFull = badge && badge.querySelector(".badge-full");
    var curTxt = badgeFull ? badgeFull.textContent : (badge ? badge.textContent : "—");
    var h = '<div class="rf-kv"><span class="rf-k">当前页面数据</span><span class="rf-v">' + esc(curTxt) + '</span></div>';
    var staleTxt = window.StockDash && typeof window.StockDash.staleSummary === "function" ? window.StockDash.staleSummary() : "";
    var staleItems = window.StockDash && typeof window.StockDash.staleItems === "function" ? window.StockDash.staleItems() : [];
    var running = phase === "running" || phase === "finding" || phase === "dispatching" || phase === "checking";
    if (staleTxt) {
      var btns = "";
      if (staleItems && staleItems.length) {
        var seenSc = {};
        var chips = [];
        staleItems.forEach(function (it) {
          var sc = scopeOf(it.scope);
          if (seenSc[sc]) return;
          seenSc[sc] = true;
          var eta = (SCOPE_META[sc] && SCOPE_META[sc].eta) || "约 30 秒";
          chips.push('<button type="button" class="btn rf-stale-btn" data-rf="trigger" data-scope="' + esc(sc) + '"' + (running ? " disabled" : "") + '>单独重刷 ' + esc(it.name) + "（" + esc(eta) + "）</button>");
        });
        if (chips.length) btns = '<div class="rf-stale-acts">' + chips.join("") + "</div>";
      }
      h += '<div class="rf-kv rf-stale-kv"><span class="rf-k">缓存提示</span><span class="rf-v rf-stale-note">' + esc(staleTxt) + '：对应数据最近一次后台更新失败，当前展示的是上一次保存的缓存。可直接点下方按钮单独重刷，无需跑全量。' + btns + '</span></div>';
    }
    if (latestRun) {
      h += '<div class="rf-kv"><span class="rf-k">最近一次 Actions 运行</span><span class="rf-v"><span class="rf-pill ' + statusCls(latestRun) + '">' + esc(statusZh(latestRun)) + '</span> · ' + esc(eventZh(latestRun.event)) + ' · ' + esc(fmtBj(latestRun.updated_at || latestRun.created_at)) + ' · <a href="' + esc(safeUrl(latestRun.html_url)) + '" target="_blank" rel="noopener noreferrer">查看 ↗</a></span></div>';
    } else {
      h += '<div class="rf-kv"><span class="rf-k">最近一次 Actions 运行</span><span class="rf-v">' + esc(latestErr || "读取中…") + '</span></div>';
    }
    box.innerHTML = h;
  }

  function renderToken() {
    if (!modal) return;
    var st = modal.querySelector("#rf-token-state");
    var has = !!getToken();
    if (st) st.innerHTML = has ? '<span class="rf-pill rf-s-ok">已保存 Token</span>' : '<span class="rf-pill">未配置 Token</span>';
    var clr = modal.querySelector('[data-rf="token-clear"]');
    if (clr) clr.hidden = !has;
    var msg = modal.querySelector("#rf-token-msg");
    if (msg) { msg.className = "rf-msg" + (tokenMsg ? " rf-m-" + tokenMsg.kind : ""); msg.textContent = tokenMsg ? tokenMsg.text : ""; }
    var sum = modal.querySelector("#rf-token-sum-state");
    if (sum) sum.textContent = has ? "已配置" : "未配置";
  }

  function renderModal() {
    if (!modal) return;
    renderStatus();
    var nb = modal.querySelector("#rf-notice");
    nb.hidden = !notice;
    if (notice) { nb.className = "rf-notice rf-m-" + notice.kind; nb.innerHTML = notice.html; }
    var pb = modal.querySelector("#rf-progress-wrap");
    var showP = phase === "finding" || phase === "running" || phase === "done" || phase === "failed" || phase === "dispatching" || phase === "checking";
    pb.hidden = !showP;
    pb.innerHTML = showP ? progressHtml() : "";

    var lb = modal.querySelector('[data-rf="live-now"]');
    if (lb) {
      lb.disabled = liveBusy;
      lb.textContent = liveBusy ? "⚡ 正在秒刷实时行情与资讯…" : "⚡ 秒刷实时行情与资讯（1–3 秒）";
    }
    var lm = modal.querySelector("#rf-live-msg");
    if (lm) {
      lm.className = "rf-msg" + (liveMsg ? " rf-m-" + liveMsg.kind : "");
      lm.textContent = liveMsg ? liveMsg.text : "";
    }

    var running = phase === "running" || phase === "finding" || phase === "dispatching" || phase === "checking";
    var hasTok = !!getToken();
    var triggers = modal.querySelectorAll('[data-rf="trigger"]');
    for (var i = 0; i < triggers.length; i++) {
      triggers[i].disabled = running;
    }
    var tierHint = modal.querySelector("#rf-tier-hint");
    if (tierHint) {
      tierHint.textContent = hasTok
        ? "日常刷新收盘价、中文新闻和汇率点「极速更新（约 45 秒）」即可；全量已改为并发执行，约 2–3 分钟完成。"
        : "后台更新需先在下方保存 GitHub Token；顶部的「秒刷实时行情与资讯」无需 Token 随时可用。";
    }
    renderToken();
  }

  function renderButton() {
    var running = phase === "running" || phase === "finding" || phase === "dispatching" || phase === "checking";
    var partial = deployOnlyFailed();
    var full = btn.querySelector(".rf-full"), short = btn.querySelector(".rf-short");
    var f = "刷新数据", s = "刷新", label = "刷新数据";
    btn.classList.toggle("is-running", running);
    btn.classList.toggle("is-done", phase === "done");
    btn.classList.toggle("is-failed", phase === "failed" && !partial);
    btn.classList.toggle("is-partial", partial);
    if (running) { f = "刷新中…"; s = "刷新中"; label = "数据刷新中，点击查看进度"; }
    else if (phase === "done") { f = "刷新完成"; s = "完成"; label = "后台刷新并部署完成，点击查看"; }
    else if (partial) { f = "已更新·未部署"; s = "未部署"; label = "数据已更新但部署失败，线上仍是上一版，点击查看"; }
    else if (phase === "failed") { f = "刷新失败"; s = "失败"; label = "刷新任务未成功，点击查看"; }
    if (full) full.textContent = f;
    if (short) short.textContent = s;
    btn.setAttribute("aria-label", label);
  }
  function renderAll() { renderButton(); if (modal && !modal.hidden) renderModal(); ensureTick(); }

  function ensureTick() {
    var running = phase === "running" || phase === "finding";
    if (running && !tickTimer) tickTimer = setInterval(function () {
      if (!modal || modal.hidden) return;
      var els = modal.querySelectorAll(".rf-elapsed");
      for (var i = 0; i < els.length; i++) els[i].textContent = fmtDur(Date.now() - Number(els[i].getAttribute("data-start")));
    }, 1000);
    if (!running && tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }

  var toastTimer = null;
  function toast(html) {
    var t = document.getElementById("rf-toast");
    if (!t) {
      t = document.createElement("div");
      t.id = "rf-toast"; t.className = "rf-toast"; t.setAttribute("role", "status");
      document.body.appendChild(t);
    }
    t.innerHTML = '<span>' + html + '</span><button type="button" class="btn" data-rf="toast-open">查看</button>';
    t.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 20000);
  }

  // ------------------------------------------------------------ modal
  function ensureModal() {
    if (modal) return modal;
    modal = document.createElement("div");
    modal.className = "earn-modal rf-modal";
    modal.id = "rf-modal";
    modal.hidden = true;
    modal.innerHTML = '<div class="em-backdrop" data-rf="close"></div>' +
      '<div class="em-dialog rf-dialog" role="dialog" aria-modal="true" aria-labelledby="rf-title">' +
      '<div class="em-head"><div class="em-titles"><div class="em-company" id="rf-title">数据刷新中心</div><div class="em-sub">支持 1–3 秒原地秒刷实时行情，或按需触发后台并发更新</div></div>' +
      '<button type="button" class="em-close" data-rf="close" aria-label="关闭">×</button></div>' +
      '<div class="em-body">' +
      '<section class="rf-sec"><h4>当前数据状态 <button type="button" class="rf-linkbtn" data-rf="recheck">重新检查状态</button></h4><div id="rf-status"></div></section>' +
      '<div id="rf-notice" class="rf-notice" role="status" hidden></div>' +
      '<div id="rf-progress-wrap" hidden></div>' +
      '<section class="rf-sec rf-actions">' +
      '<button type="button" class="btn em-btn-primary rf-main" data-rf="live-now">⚡ 秒刷实时行情与资讯（1–3 秒）</button>' +
      '<p id="rf-live-msg" class="rf-msg" role="status"></p>' +
      '<p class="rf-hint">无需等待后台任务：直接刷新全部美/港/A 股实时报价、动态股新闻并拉取最新线上快照。</p>' +
      '<div class="rf-tier-label">后台更新与部署（GitHub Actions 并发加速）</div>' +
      '<div class="rf-tier-grid">' +
      '<button type="button" class="btn rf-tier-btn is-primary-tier" data-rf="trigger" data-scope="quick"><span class="rf-tb-t">🚀 极速更新核心股与新闻</span><span class="rf-tb-d">约 45 秒 · 收盘/中译新闻/汇率</span></button>' +
      '<button type="button" class="btn rf-tier-btn" data-rf="trigger" data-scope="macro"><span class="rf-tb-t">📊 仅刷新全部宏观</span><span class="rf-tb-d">约 1 分钟 · FOMC/非农/CPI/PCE</span></button>' +
      '<button type="button" class="btn rf-tier-btn rf-tier-wide" data-rf="trigger" data-scope="all"><span class="rf-tb-t">🔄 全量并发更新</span><span class="rf-tb-d">约 2–3 分钟 · 含 2.1 万只搜索名单、SEC 财报、美股筛选与全部宏观</span></button>' +
      '</div>' +
      '<p id="rf-tier-hint" class="rf-hint"></p>' +
      '<div class="rf-row">' +
      '<button type="button" class="btn" data-rf="reload-cache" title="线上已更新但当前页面仍显示旧数据时使用">清除本机缓存重载</button>' +
      '<a class="btn" href="' + WF_PAGE + '" target="_blank" rel="noopener noreferrer">前往 GitHub Actions ↗</a>' +
      '</div>' +
      '</section>' +
      '<details class="rf-sec rf-token" id="rf-token-details"><summary>GitHub Token 本地安全配置 <span class="rf-pill" id="rf-token-sum-state"></span></summary>' +
      '<div class="rf-token-body">' +
      '<div id="rf-token-state"></div>' +
      '<label class="rf-label" for="rf-token">Fine-grained Personal Access Token</label>' +
      '<div class="rf-token-row"><input id="rf-token" type="password" autocomplete="off" spellcheck="false" placeholder="粘贴 github_pat_… ">' +
      '<button type="button" class="btn em-btn-primary" data-rf="token-save">保存到本地</button></div>' +
      '<div class="rf-row"><button type="button" class="btn" data-rf="token-test">测试权限 / 连接</button><button type="button" class="btn" data-rf="token-clear">清除 Token</button></div>' +
      '<p id="rf-token-msg" class="rf-msg" role="status"></p>' +
      '<p class="rf-hint">🔒 Token 仅保存在当前设备浏览器本地，绝不会上传或写入代码；公共仓库只需勾选该单仓库的 <code>Actions: Read and write</code> 权限即可。</p>' +
      '<p class="rf-hint">还没有 Token？<a href="' + TOKEN_PAGE + '" target="_blank" rel="noopener noreferrer">前往 GitHub 创建 Fine-grained Token ↗</a>（Repository access 选择 Only select repositories → ' + REPO + '；Permissions → Actions 选 Read and write）。</p>' +
      '</div></details>' +
      '</div></div>';
    document.body.appendChild(modal);
    tokenDetails = modal.querySelector("#rf-token-details");
    return modal;
  }

  function openModal() {
    ensureModal();
    lastFocus = document.activeElement;
    modal.hidden = false;
    document.documentElement.classList.add("earn-lock");
    tokenDetails.open = !getToken();
    var t = document.getElementById("rf-toast"); if (t) t.hidden = true;
    renderModal();
    var c = modal.querySelector(".em-close"); if (c) c.focus();
    fetchLatest().then(function (r) {
      var runs = r && r.ok ? r.runs : [];
      var active = (runs || []).filter(isActive)[0];
      if (active && (phase === "idle" || ((phase === "done" || phase === "failed") && (!track || !track.run || track.run.id !== active.id)))) {
        notice = { kind: "info", html: "当前已有刷新任务正在运行，下方为它的实时进度。" };
        startTracking(active);
      } else if (phase === "running" || phase === "finding") { stopPoll(); poll(); }
      renderAll();
    });
  }
  function closeModal() {
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    if (!document.querySelector(".earn-modal:not([hidden])")) document.documentElement.classList.remove("earn-lock");
    var inp = modal.querySelector("#rf-token"); if (inp) inp.value = "";
    if (lastFocus && lastFocus.focus) try { lastFocus.focus({ preventScroll: true }); } catch (e) {}
    schedulePoll();
  }

  document.addEventListener("click", function (e) {
    var t = e.target.closest && e.target.closest("#refresh-open,[data-rf]");
    if (!t) return;
    if (t.id === "refresh-open") { openModal(); return; }
    var a = t.getAttribute("data-rf");
    if (a === "close") closeModal();
    else if (a === "live-now") runLiveNow();
    else if (a === "trigger") trigger(t.getAttribute("data-scope") || "quick");
    else if (a === "redeploy") redeploy();
    else if (a === "recheck") recheck();
    else if (a === "reload" || a === "reload-cache") reloadFresh();
    else if (a === "reset") { trackSeq++; stopPoll(); phase = "idle"; track = null; jobs = null; notice = null; rerunWatch = null; saveTrack(); renderAll(); }
    else if (a === "toast-open") { var tt = document.getElementById("rf-toast"); if (tt) tt.hidden = true; openModal(); }
    else if (a === "token-save") {
      var inp = modal.querySelector("#rf-token");
      var v = inp ? inp.value.trim() : "";
      if (!v) { tokenMsg = { kind: "warn", text: "请先输入 Token。" }; renderToken(); return; }
      if (!isValidTokenAscii(v)) { tokenMsg = { kind: "err", text: "Token 包含非法空白、换行或非 ASCII 字符，请重新从 GitHub 复制。" }; renderToken(); return; }
      // [FIX-H8] 原先忽略 setToken 写入异常仍提示保存成功；改为检查返回值并在失败时明确报错
      if (!setToken(v)) {
        tokenMsg = { kind: "err", text: "保存失败：浏览器本地存储不可用或空间已满（例如无痕模式受限）。" };
        renderToken();
        return;
      }
      inp.value = "";
      tokenMsg = { kind: "ok", text: "已保存到本设备浏览器本地。" };
      if (notice && notice.kind === "warn") notice = null;
      renderAll();
    } else if (a === "token-clear") {
      setToken(""); tokenMsg = { kind: "info", text: "已清除本设备保存的 Token。" }; renderAll();
    } else if (a === "token-test") testToken();
  });
  document.addEventListener("keydown", function (e) {
    if (!modal || modal.hidden) return;
    if (window.StockDash && window.StockDash.handleModalKeydown) {
      if (e.key === "Escape") e.preventDefault();
      window.StockDash.handleModalKeydown(modal, e, closeModal);
    } else if (e.key === "Escape") {
      e.preventDefault(); closeModal();
    }
  });
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && (phase === "running" || phase === "finding")) { stopPoll(); poll(); }
  });

  // ------------------------------------------------------------ boot
  (function init() {
    var saved = loadTrack();
    renderButton();
    if (!saved) return;
    fetchLatest().then(function (r) {
      if (phase !== "idle") return;
      var runs = r && r.ok ? r.runs : [];
      var active = (runs || []).filter(isActive)[0];
      if (saved && saved.id) {
        return fetchRun(saved.id).then(function (run) {
          if (phase !== "idle") return;
          if (run && isActive(run)) startTracking(run, saved.scope);
          else if (run && run.status === "completed") { track = { id: run.id, run: run, scope: saved.scope || inferScopeFromRun(run) || "all" }; finish(run); }
          else { track = null; saveTrack(); if (active) startTracking(active); }
          renderAll();
        });
      }
      if (saved && saved.dispatchedAt && Date.now() - saved.dispatchedAt < FIND_TIMEOUT_MS) {
        track = { id: null, dispatchedAt: saved.dispatchedAt, prevMaxRunId: saved.prevMaxRunId || 0, run: null, scope: saved.scope || "all" }; phase = "finding"; poll();
      } else if (saved) { saveTrack(); }
      if (active && phase === "idle") startTracking(active);
      renderAll();
    });
  })();

  document.addEventListener("stockdash:stalechecked", function () {
    if (modal && modal.querySelector("#rf-status")) renderStatus();
  });

  document.addEventListener("stockdash:refreshstate", function (ev) {
    var d = ev && ev.detail;
    if (!d || d.source !== "macro") return;
    if (d.phase === "done" && modal && !modal.hidden) {
      fetchLatest().then(renderAll);
    } else if ((d.phase === "running" || d.phase === "finding") && phase === "idle" && d.runId) {
      fetchRun(d.runId).then(function (run) {
        if (run && isActive(run) && phase === "idle") startTracking(run, d.scope);
      });
    }
  });

  window.StockRefreshCenter = {
    getState: function () { return { phase: phase, busy: busy, pollFails: pollFails, track: track, notice: notice }; },
    _api: api
  };

})();
