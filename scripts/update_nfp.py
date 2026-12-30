#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成 data/nfp.json：美国非农就业报告（Employment Situation），按公布年份归类 2026 / 2027。

数据来源（仅美国劳工统计局 BLS 官方）：
  - 发布日程：https://www.bls.gov/schedule/news_release/empsit.htm
  - 历史发布存档索引：https://www.bls.gov/bls/news-release/empsit.htm
  - 每期官方新闻稿：https://www.bls.gov/news.release/archives/empsit_MMDDYYYY.htm
  - BLS 公共数据 API v1：CES0000000001（非农就业总人数）、LNS14000000（失业率）、
    CES0500000003（平均时薪）、LNS11300000（劳动参与率）——用于给出“当前修正后”数值。
卡片主数值采用当期官方新闻稿首次公布的数字（与新闻稿原文一致）；API 修正值单独列出。
bls.gov 网页对部分自动抓取返回 403 时，改读 Internet Archive 保存的同一 bls.gov 页面快照。

仅使用 Python 标准库。关键数据获取失败时保留已有 data/nfp.json 并以 0 退出。
"""
import datetime as dt
import gzip
import html
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
if HERE not in sys.path:
    sys.path.insert(0, HERE)
from _common import (  # noqa: E402
    atomic_write_json,
    bls_api_endpoint,
    bls_api_request,
    http_get_bytes,
    mark_stale_file as _mark_stale_file,
    read_json,
)

BASE = "https://www.bls.gov"
SCHED_URL = BASE + "/schedule/news_release/empsit.htm"
ARCH_URL = BASE + "/bls/news-release/empsit.htm"
CURRENT_URL = BASE + "/news.release/empsit.nr0.htm"
# [FIX-B3] 原先写死 BLS API v1 在共享 CI IP 易触发匿名限流；改为配置 BLS_API_KEY 时自动走 v2，未配置仍走 v1
API_URL = bls_api_endpoint()
SERIES = {"payroll": "CES0000000001", "unemp": "LNS14000000", "ahe": "CES0500000003", "lfpr": "LNS11300000"}
OUT = os.path.join(ROOT, "data", "nfp.json")
ET = ZoneInfo("America/New_York")
BJ = ZoneInfo("Asia/Shanghai")
# 动态滚动年份（按美东时区）：至少包含 2026，并始终包含当前年份与下一年
NOW_YEAR = dt.datetime.now(ET).year
YEARS = sorted(set([2026, NOW_YEAR, NOW_YEAR + 1]))
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
MONTHS = {m: i + 1 for i, m in enumerate(["January", "February", "March", "April", "May", "June", "July",
                                          "August", "September", "October", "November", "December"])}
MON_ABBR = {"Jan": 1, "Feb": 2, "Mar": 3, "Apr": 4, "May": 5, "Jun": 6, "Jul": 7, "Aug": 8, "Sep": 9, "Sept": 9,
            "Oct": 10, "Nov": 11, "Dec": 12}
NOTES = []


def log(*a):
    print(*a, file=sys.stderr)


def _get(url, data=None, headers=None, timeout=45, tries=4):
    h = {"User-Agent": UA, "Accept": "text/html,application/json,*/*", "Accept-Language": "en-US,en;q=0.9"}
    if headers:
        h.update(headers)
    status, raw = http_get_bytes(url, headers=h, data=data, timeout=timeout, tries=tries, backoff=2.0)
    return status, raw.decode("utf-8", "replace")


_BLS_DIRECT_403 = False  # 本次运行中 bls.gov 一旦返回 403，后续直接走 Internet Archive 快照


def fetch_bls(url):
    """先直接访问 bls.gov；失败时读取 Internet Archive 上同一官方页面的快照。返回 (text, via, archive_url)。"""
    global _BLS_DIRECT_403
    if not _BLS_DIRECT_403:
        try:
            st, txt = _get(url, timeout=20, tries=2)
            if st == 200 and "Access Denied" not in txt[:3000] and ("THE EMPLOYMENT SITUATION" in txt.upper() or "Employment Situation" in txt):
                return txt, "bls.gov", None
        except urllib.error.HTTPError as e:
            if e.code == 403:
                _BLS_DIRECT_403 = True
                log("bls.gov 返回 403，本次运行后续直接使用 Internet Archive 快照")
            log("bls.gov 直接访问失败 %s: %s" % (url, e))
        except Exception as e:  # noqa
            log("bls.gov 直接访问失败 %s: %s" % (url, e))
    # [FIX-P0] 使用当前 UTC 时间戳，避免 /web/{YEAR}id_/ 被 Wayback 重定向至当年 1 月 1 日旧快照
    wb_ts = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d%H%M%S")
    snap_raw = "https://web.archive.org/web/%sid_/" % wb_ts + url
    snap_view = "https://web.archive.org/web/%s/" % wb_ts + url
    last = None
    for i in range(2):
        try:
            st, txt = _get(snap_raw, timeout=20, tries=1)
            if st == 200 and ("THE EMPLOYMENT SITUATION" in txt.upper() or "Employment Situation" in txt) and "Access Denied" not in txt[:3000]:
                NOTES.append("wayback:" + url)
                return txt, "internet_archive", snap_view
            last = RuntimeError("快照内容不是非农新闻稿页面")
        except Exception as e:  # noqa
            last = e
        if i == 0:
            time.sleep(2)
    log("archive.org 快照访问失败 %s: %s" % (url, last))
    raise RuntimeError("无法获取 " + url)


def fetch_api():
    global API_URL
    API_URL, d = bls_api_request(SERIES.values(), YEARS[0] - 2, YEARS[-1], user_agent=UA)
    if d.get("status") != "REQUEST_SUCCEEDED":
        raise RuntimeError("BLS API: %s %s" % (d.get("status"), d.get("message")))
    inv = {v: k for k, v in SERIES.items()}
    out = {}
    for s in d["Results"]["series"]:
        key = inv.get(s["seriesID"])
        m = {}
        for x in s["data"]:
            if not re.match(r"^M(0[1-9]|1[0-2])$", x["period"]):
                continue
            try:
                m[(int(x["year"]), int(x["period"][1:]))] = float(x["value"])
            except ValueError:
                pass
        out[key] = m
    return out


def pre_text(page):
    pres = re.findall(r"<pre[^>]*>(.*?)</pre>", page, re.S | re.I)
    if pres:
        t = html.unescape(re.sub(r"<[^>]+>", "", pres[0]))  # 第一个 <pre> 为新闻稿正文，其后为 FAQ 与技术说明
    else:
        t = html.unescape(re.sub(r"<[^>]+>", "", page))
    return t.replace("\r", "").replace("\xa0", " ")


def paragraphs(t):
    ps = [re.sub(r"\s+", " ", p).strip() for p in re.split(r"\n\s*\n", t) if p.strip()]
    return ps


def num(s):
    return int(s.replace(",", ""))


def signed(s):
    return int(s.replace(",", "").replace("+", ""))


def parse_release(page):
    t = pre_text(page)
    ps = paragraphs(t)
    ti = next((i for i, p in enumerate(ps) if p.upper().startswith("THE EMPLOYMENT SITUATION")), None)
    if ti is None:
        raise ValueError("未找到新闻稿标题")
    title = ps[ti]
    m = re.search(r"THE EMPLOYMENT SITUATION\s*[-–—]+\s*([A-Z]+)\s+(\d{4})", title.upper())
    ref = (int(m.group(2)), MONTHS[m.group(1).capitalize()]) if (m and m.group(1).capitalize() in MONTHS) else None
    emb = re.search(r"8:30 a\.m\. \(ET\)\s+\w+,\s+([A-Z][a-z]+)\.?\s+(\d{1,2}),\s+(\d{4})", t)
    rel_date = None
    if emb:
        mon = emb.group(1)
        mi = MONTHS.get(mon) or MON_ABBR.get(mon[:3])
        if mi:
            try:
                rel_date = dt.date(int(emb.group(3)), mi, int(emb.group(2)))
            except ValueError:
                rel_date = None
    lead = ps[ti + 1] if ti + 1 < len(ps) else ""
    # 正文摘要：标题到下期发布预告为止（不含表格、FAQ 与技术说明）
    excerpt = []
    for p in ps[ti:]:
        core = p.lstrip("_ ")
        if core.startswith("Table A") or core.startswith("HOUSEHOLD DATA") or core.startswith("ESTABLISHMENT DATA"):
            break
        if core.startswith("____") or set(core) <= set("_| ") and core:
            continue
        if core.startswith("|") or (core.count("|") >= 2):
            continue
        excerpt.append(core)
        if "scheduled to be" in core:
            break
    body = ps[ti:]

    res = {"title": title.replace("--", "-"), "ref": ref, "releaseDate": rel_date.isoformat() if rel_date else None,
           "lead": lead, "excerpt": excerpt}

    # 非农变动（首次公布）
    ch = None
    mm = re.search(r"nonfarm payroll employment \(([+-][\d,]+)\)", lead)
    if not mm:
        mm = re.search(r"nonfarm payroll employment[^(]*?\(([+-][\d,]+)\)", lead)
    if mm:
        ch = signed(mm.group(1))
    else:
        mm = re.search(r"nonfarm payroll employment (rose|increased|edged up|edged down|declined|decreased|fell)(?: by)? ([\d,]+)", lead)
        if mm:
            ch = num(mm.group(2)) * (-1 if mm.group(1) in ("edged down", "declined", "decreased", "fell") else 1)
        elif re.search(r"nonfarm payroll employment (?:was|changed little|was essentially unchanged)", lead) and "unchanged" in lead:
            ch = 0
    res["payrollChangeK"] = ch / 1000.0 if ch is not None else None

    ur = re.search(r"unemployment rate[^.]*?(\d+\.\d) percent", lead)
    res["unemploymentRate"] = float(ur.group(1)) if ur else None

    ahe_p = next((p for p in body if "average hourly earnings for all employees on private nonfarm payrolls" in p), "")
    res["aheText"] = ahe_p or None
    lv = re.search(r"to \$(\d+\.\d+)", ahe_p) or re.search(r"\$(\d+\.\d+)", ahe_p)
    res["aheLevel"] = float(lv.group(1)) if lv else None
    mo = re.search(r"(?:rose|increased|edged up|edged down|declined|decreased|fell) by \d+ cents?, or (\d+\.\d) percent", ahe_p)
    res["aheMomPct"] = None
    if mo:
        v = float(mo.group(1))
        if re.search(r"(edged down|declined|decreased|fell) by \d+ cents?", ahe_p):
            v = -v
        res["aheMomPct"] = v
    elif re.search(r"little changed|unchanged", ahe_p.split("Over the")[0]):
        res["aheMomPct"] = 0.0
        res["aheMomLittleChanged"] = True
    yo = re.search(r"(?:[Oo]ver the (?:past 12 months|year)|over the year),? average hourly earnings have (increased|risen|declined|decreased|fallen) by (\d+\.\d) percent", ahe_p)
    if not yo:
        yo = re.search(r"average hourly earnings have (increased|risen|declined|decreased|fallen) by (\d+\.\d) percent", ahe_p)
    if yo:
        yv = float(yo.group(2))
        if yo.group(1) in ("declined", "decreased", "fallen"):
            yv = -yv
        res["aheYoyPct"] = yv
    elif re.search(r"(?:[Oo]ver the (?:past 12 months|year)|over the year)[^.]*?(?:unchanged|little changed)", ahe_p):
        res["aheYoyPct"] = 0.0
    else:
        res["aheYoyPct"] = None

    lf = None
    for p in body:
        if "labor force participation rate" in p and (p.startswith("In ") or p.startswith("Both the labor") or p.startswith("The labor")):
            g = re.search(r"labor force participation rate.*?(\d\d\.\d) percent", p)
            if g:
                lf = float(g.group(1))
                res["lfprText"] = p
                break
    res["lfpr"] = lf

    rv = next((p for p in body if p.startswith("The change in total nonfarm payroll employment for")), None)
    res["revisionsText"] = rv
    nx = re.search(r"scheduled to be (?:published|released) on \w+, ([A-Z][a-z]+ \d{1,2}, \d{4})", t)
    res["nextScheduledText"] = nx.group(1) if nx else None
    est = next((p for p in body if p.startswith("Total nonfarm payroll employment") and "following an average monthly" in p), None)
    res["establishmentLead"] = est
    return res


def parse_archive_index(page):
    """返回 {(refYear, refMonth): archive_url}"""
    out = {}
    for href, label in re.findall(r'<a[^>]+href="([^"]+)"[^>]*>(.*?)</a>', page, re.S):
        lab = html.unescape(re.sub(r"<[^>]+>", "", label)).strip()
        m = re.match(r"^([A-Z][a-z]+) (\d{4}) Employment Situation$", lab)
        if m and m.group(1) in MONTHS and "/news.release/archives/empsit_" in href and href.endswith(".htm"):
            out[(int(m.group(2)), MONTHS[m.group(1)])] = BASE + href[href.find("/news.release"):]
    return out


def parse_schedule(page):
    """返回 {(refYear, refMonth): (releaseDate, time)}"""
    out = {}
    for row in re.findall(r"<tr[^>]*>(.*?)</tr>", page, re.S):
        cells = [html.unescape(re.sub(r"<[^>]+>", "", c)).strip() for c in re.findall(r"<t[dh][^>]*>(.*?)</t[dh]>", row, re.S)]
        if len(cells) < 3:
            continue
        a = re.match(r"^([A-Z][a-z]+)\s+(\d{4})$", cells[0])
        b = re.match(r"^([A-Z][a-z]+)\.?\s+(\d{1,2}),\s+(\d{4})$", cells[1])
        if a and b:
            ref_m = MONTHS.get(a.group(1))
            mi = MONTHS.get(b.group(1)) or MON_ABBR.get(b.group(1)[:3])
            if not (ref_m and mi):
                continue
            try:
                out[(int(a.group(2)), ref_m)] = (dt.date(int(b.group(3)), mi, int(b.group(2))), cells[2])
            except ValueError:
                continue
    return out


def beijing(d):
    t = dt.datetime(d.year, d.month, d.day, 8, 30, tzinfo=ET)
    b = t.astimezone(BJ)
    return {"beijingDate": b.strftime("%Y-%m-%d"), "beijingTime": b.strftime("%H:%M"), "beijingIso": b.isoformat(),
            "usTimeZone": t.tzname(), "utcOffsetHours": int(t.utcoffset().total_seconds() // 3600)}


def prev_month(y, m):
    return (y - 1, 12) if m == 1 else (y, m - 1)


def strength(k):
    if k is None:
        return None
    if k >= 150:
        return "strong"
    if k >= 50:
        return "moderate"
    return "weak"


def wan(k):
    v = k / 10.0
    return ("+" if v > 0 else "−" if v < 0 else "") + ("%.1f" % abs(v))


def kk(k):
    return ("+" if k > 0 else "−" if k < 0 else "") + ("%g" % abs(k)) + "K"


def zh_texts(ref, p, revised):
    mon = "%d年%d月" % ref
    k = p["payrollChangeK"]
    ur = p["unemploymentRate"]
    if k is None:
        head = "%s非农就业变动未能解析" % mon
    elif k > 0:
        head = "%s非农就业新增 %s 万人（%s）" % (mon, wan(k).lstrip("+"), kk(k))
    elif k < 0 and abs(k) < 10:
        head = "%s非农就业基本持平（%s 万人，%s）" % (mon, wan(k), kk(k))
    elif k < 0:
        head = "%s非农就业减少 %s 万人（%s）" % (mon, wan(k).lstrip("−"), kk(k))
    else:
        head = "%s非农就业基本持平" % mon
    s = head + ("，失业率 %s%%" % ur if ur is not None else "") + "。"
    parts = []
    if p.get("aheLevel") is not None:
        t = "平均时薪 $%.2f" % p["aheLevel"]
        if p.get("aheMomLittleChanged"):
            t += "，环比基本持平"
        elif p.get("aheMomPct") is not None:
            t += "，环比 %+.1f%%" % p["aheMomPct"]
        if p.get("aheYoyPct") is not None:
            t += "，同比 +%.1f%%" % p["aheYoyPct"]
        parts.append(t)
    if p.get("lfpr") is not None:
        parts.append("劳动参与率 %.1f%%" % p["lfpr"])
    if parts:
        s += "；".join(parts) + "。"
    if revised is not None and k is not None and abs(revised - k) >= 0.5:
        s += "此后经修正，%s非农变动目前为 %s 万人（%s）。" % (mon, wan(revised), kk(revised))
    takeaways = [["新增非农", head + "（当期 BLS 官方新闻稿首次公布值）。"]]
    if revised is not None:
        takeaways.append(["修正后数值", "按 BLS 当前数据（含后续修正），%s非农变动为 %s 万人（%s）。" % (mon, wan(revised), kk(revised))])
    if ur is not None:
        takeaways.append(["失业率", "失业率 %s%%。" % ur])
    if p.get("aheLevel") is not None:
        takeaways.append(["平均时薪", parts[0] + "（私营非农全体员工）。"])
    if p.get("lfpr") is not None:
        takeaways.append(["劳动参与率", "劳动参与率 %.1f%%。" % p["lfpr"]])
    return s, takeaways


def nfp_cache_complete(o):
    """缓存月份是否为已核实且完整的已公布数据（可安全复用，不再请求新闻稿）。"""
    if not isinstance(o, dict) or o.get("status") != "released":
        return False
    if o.get("payrollChangeK") is None or o.get("unemploymentRate") is None:
        return False
    if not (o.get("summaryZh") or "").strip():
        return False
    if not o.get("takeawaysZh"):
        return False
    return True


def latest_released_id(old):
    rel = [o for o in old.values() if isinstance(o, dict) and o.get("status") == "released" and o.get("releaseDate")]
    if not rel:
        return None
    return max(rel, key=lambda o: (o.get("releaseDate") or "", o.get("id") or "")).get("id")


def api_revision(api, ref):
    """按 BLS API 当前值计算修正后非农变动与 API 最新值；返回 (revised, api_vals)。"""
    revised = None
    api_vals = {}
    if api:
        ry, rm = ref
        pv = api["payroll"].get(ref)
        pp = api["payroll"].get(prev_month(*ref))
        if pv is not None and pp is not None:
            revised = pv - pp
        ahe_cur = api["ahe"].get(ref)
        ahe_prev = api["ahe"].get(prev_month(*ref))
        ahe_yoy_prev = api["ahe"].get((ry - 1, rm))
        ahe_mom_rev = round((ahe_cur / ahe_prev - 1) * 100, 1) if (ahe_cur and ahe_prev) else None
        ahe_yoy_rev = round((ahe_cur / ahe_yoy_prev - 1) * 100, 1) if (ahe_cur and ahe_yoy_prev) else None
        api_vals = {
            "payrollLevelK": pv,
            "unemploymentRate": api["unemp"].get(ref),
            "aheLevel": ahe_cur,
            "aheMomPct": ahe_mom_rev,
            "aheYoyPct": ahe_yoy_rev,
            "lfpr": api["lfpr"].get(ref),
        }
    return revised, api_vals


def reuse_nfp_item(o, ref, api):
    """复用缓存的历史已公布月份，并用本次 BLS API 当前值刷新修正值（不请求新闻稿）。"""
    item = dict(o)
    item.pop("stale", None)
    item.pop("lastError", None)
    if not api:
        return item
    revised, api_vals = api_revision(api, ref)
    if revised is None and item.get("payrollChangeRevisedK") is not None:
        return item  # API 中该月数据缺失：保留缓存
    old_api = item.get("apiLatest") or {}
    for k, v in list(api_vals.items()):
        if v is None and old_api.get(k) is not None:
            api_vals[k] = old_api.get(k)
    parsed = {k: item.get(k) for k in ("payrollChangeK", "unemploymentRate", "aheLevel", "aheMomPct",
                                       "aheMomLittleChanged", "aheYoyPct", "lfpr")}
    s_, tk = zh_texts(ref, parsed, revised)
    item.update({
        "payrollChangeRevisedK": revised,
        "apiLatest": api_vals,
        "summaryZh": s_,
        "takeawaysZh": [{"topic": a, "text": b} for a, b in tk],
    })
    return item


def archive_url_for_date(d):
    return BASE + "/news.release/archives/empsit_%02d%02d%04d.htm" % (d.month, d.day, d.year)


def ckp_reuse(o_it, rid, latest_old_id, today_et):
    if not nfp_cache_complete(o_it) or rid == latest_old_id or not o_it.get("releaseDate"):
        return False
    try:
        return dt.date.fromisoformat(o_it["releaseDate"]) <= today_et
    except ValueError:
        return False


def next_release_date_after(latest_id, old, schedule):
    """最新已公布一期之后的下一次计划公布日（来自本次日程或缓存中的日程日期）；未知时返回 None。"""
    latest = old.get(latest_id) if latest_id else None
    if not isinstance(latest, dict) or not latest.get("releaseDate"):
        return None
    try:
        ld = dt.date.fromisoformat(latest["releaseDate"])
    except ValueError:
        return None
    cands = []
    for o in old.values():
        if isinstance(o, dict) and o.get("releaseDate"):
            try:
                d = dt.date.fromisoformat(o["releaseDate"])
            except ValueError:
                continue
            if d > ld:
                cands.append(d)
    for _ref, sd in (schedule or {}).items():
        d = sd[0] if isinstance(sd, tuple) else sd
        if isinstance(d, dt.date) and d > ld:
            cands.append(d)
    return min(cands) if cands else None


def between_releases(rid, o_it, latest_old_id, old, schedule, today_et, complete_fn):
    """最新一期已完整核实、且下一次公布日尚未到来：处于两次公布之间，可直接复用缓存（不因快照限流误报 stale）。"""
    if not latest_old_id or rid != latest_old_id or not complete_fn(o_it):
        return False
    nd = next_release_date_after(latest_old_id, old, schedule)
    return nd is not None and nd > today_et


def mark_stale_file(err_msg):
    _mark_stale_file(OUT, err_msg, indent=1)


def _required_cached_years(today_et: dt.date):
    """BLS 通常在 10-12 月才发布下一年日程，1-9 月仅要求当年日程在缓存中，10 月起再要求次年。"""
    req = {today_et.year}
    if today_et.month >= 10:
        req.add(today_et.year + 1)
    return req


def can_skip_bls_pages(latest_old_id, latest_entry, next_cached_d, cached_years, today_et: dt.date) -> bool:
    return bool(
        latest_old_id
        and nfp_cache_complete(latest_entry)
        and next_cached_d is not None
        and next_cached_d > today_et
        and _required_cached_years(today_et).issubset(cached_years)
    )


def main():
    today_et = dt.datetime.now(ET).date()
    old_doc = {}
    old = {}
    if os.path.exists(OUT):
        old_doc = read_json(OUT, {})
        old = {r["id"]: r for r in (old_doc.get("releases") if isinstance(old_doc, dict) else []) if isinstance(r, dict) and "id" in r}
    cached_schedule = {}
    for o0 in old.values():
        if isinstance(o0, dict) and o0.get("refYear") and o0.get("refMonth") and o0.get("releaseDate"):
            try:
                cached_schedule[(int(o0["refYear"]), int(o0["refMonth"]))] = (dt.date.fromisoformat(o0["releaseDate"]), "")
            except Exception:
                pass
    latest_old_id = latest_released_id(old)
    next_cached_d = next_release_date_after(latest_old_id, old, cached_schedule) if latest_old_id else None
    cached_years = {d.year for d, _ in cached_schedule.values()}
    skip_bls_pages = can_skip_bls_pages(latest_old_id, old.get(latest_old_id), next_cached_d, cached_years, today_et)

    schedule, archives = {}, {}
    via1 = old_doc.get("scheduleVia") if isinstance(old_doc, dict) else None
    sched_arch = old_doc.get("scheduleArchiveUrl") if isinstance(old_doc, dict) else None
    via2 = old_doc.get("archiveIndexVia") if isinstance(old_doc, dict) else None
    arch_arch = old_doc.get("archiveIndexArchiveUrl") if isinstance(old_doc, dict) else None
    sched_err = arch_err = None
    if skip_bls_pages:
        schedule = dict(cached_schedule)
        log("最新一期 %s 已完整核实且下一次公布日 %s 尚未到来，跳过 BLS/Wayback 日程页与存档页抓取（仅跑 BLS API 核对修正值）" % (latest_old_id, next_cached_d))
    else:
        try:
            sched_page, via1, sched_arch = fetch_bls(SCHED_URL)
            schedule = parse_schedule(sched_page)
            if not schedule:
                sched_err = "未能解析 BLS 发布日程"
        except Exception as e:
            sched_err = "BLS 发布日程获取失败：%s" % e
        try:
            arch_page, via2, arch_arch = fetch_bls(ARCH_URL)
            archives = parse_archive_index(arch_page)
        except Exception as e:
            arch_err = "BLS 存档索引获取失败：%s" % e
            log("存档索引获取失败：%s（继续，使用缓存月份与按日程日期定位的新闻稿）" % e)
        if sched_err:
            log("%s；尝试沿用缓存中的发布日期" % sched_err)
            schedule = dict(cached_schedule)
            if not schedule:
                if os.path.exists(OUT):
                    mark_stale_file(sched_err)
                    return 0
                return 1
    current, via3, cur_arch = None, None, None
    if not skip_bls_pages:
        try:
            cur_page, via3, cur_arch = fetch_bls(CURRENT_URL)
            current = parse_release(cur_page)
        except Exception as e:
            log("最新稿 %s 获取失败：%s" % (CURRENT_URL, e))
    api = None
    api_err = None
    try:
        api = fetch_api()
    except Exception as e:
        api_err = str(e)
        log("BLS API 获取失败：%s（继续，仅使用新闻稿数值）" % e)

    # 参考月份集合：发布年份在 YEARS 内
    refs = set()
    for (ry, rm), (d, _) in schedule.items():
        if d.year in YEARS:
            refs.add((ry, rm))
    for (ry, rm), url in archives.items():
        m = re.search(r"empsit_(\d{2})(\d{2})(\d{4})\.htm", url)
        if m and int(m.group(3)) in YEARS:
            refs.add((ry, rm))
    if current and current.get("ref"):
        refs.add(tuple(current["ref"]))
    for rid0, o0 in old.items():
        if isinstance(o0, dict) and o0.get("status") == "released" and o0.get("refYear") and o0.get("refMonth"):
            refs.add((int(o0["refYear"]), int(o0["refMonth"])))
    reused_ids = []

    releases = []
    stale_ids = []
    now_et = dt.datetime.now(ET)
    for ref in sorted(refs):
        ry, rm = ref
        rid = "nfp-%d%02d" % ref
        item = {"id": rid, "refYear": ry, "refMonth": rm, "refLabel": "%d年%d月" % ref,
                "title": "%d年%d月非农就业报告" % ref}
        parsed = None
        rel_via = None
        rel_arch = None
        o_it = old.get(rid)
        nfp_latest_reuse = between_releases(rid, o_it, latest_old_id, old, schedule, today_et, nfp_cache_complete)
        if nfp_latest_reuse:
            log("%s 为最新一期且缓存完整，下一次公布日 %s 尚未到来：复用已核实新闻稿（修正值仍用 BLS API 刷新）" % (rid, next_release_date_after(latest_old_id, old, schedule)))
        if ckp_reuse(o_it, rid, latest_old_id, today_et) or nfp_latest_reuse:
            releases.append(reuse_nfp_item(o_it, ref, api))
            reused_ids.append(rid)
            continue
        candidates = []
        if ref in archives:
            candidates.append(archives[ref])
        if o_it and o_it.get("releaseUrl") and o_it.get("releaseUrl") not in candidates:
            candidates.append(o_it.get("releaseUrl"))
        if ref in schedule and schedule[ref][0] <= today_et:
            u_arch = archive_url_for_date(schedule[ref][0])
            if u_arch not in candidates:
                candidates.append(u_arch)
        if current and current.get("ref") and tuple(current["ref"]) == ref:
            candidates.append(CURRENT_URL)
        url = candidates[0] if candidates else None
        for u in candidates:
            try:
                if u == CURRENT_URL:
                    parsed, rel_via, rel_arch = current, via3, cur_arch
                else:
                    page, rel_via, rel_arch = fetch_bls(u)
                    parsed = parse_release(page)
                if parsed and parsed.get("ref") and tuple(parsed["ref"]) != ref:
                    parsed = None
                    continue
                url = u
                break
            except Exception as e:
                log("新闻稿获取失败 %s: %s" % (u, e))
        rel_d = None
        if parsed and parsed.get("releaseDate"):
            rel_d = dt.date.fromisoformat(parsed["releaseDate"])
        elif ref in schedule:
            rel_d = schedule[ref][0]
        elif url:
            m = re.search(r"empsit_(\d{2})(\d{2})(\d{4})\.htm", url)
            if m:
                rel_d = dt.date(int(m.group(3)), int(m.group(1)), int(m.group(2)))
        if rel_d is None:
            continue
        if ref in schedule and schedule[ref][0] != rel_d:
            log("注意：%s 日程日期 %s 与新闻稿日期 %s 不一致" % (rid, schedule[ref][0], rel_d))
        item.update({"releaseDate": rel_d.isoformat(), "releaseTimeEt": "08:30",
                     "usDateText": "%d 年 %d 月 %d 日" % (rel_d.year, rel_d.month, rel_d.day),
                     "beijing": beijing(rel_d), "year": rel_d.year,
                     "scheduleConfirmed": ref in schedule or bool(url)})
        due = now_et >= dt.datetime(rel_d.year, rel_d.month, rel_d.day, 8, 30, tzinfo=ET)
        released = due and parsed is not None
        if released:
            revised = None
            api_vals = {}
            if api:
                pv = api["payroll"].get(ref)
                pp = api["payroll"].get(prev_month(*ref))
                if pv is not None and pp is not None:
                    revised = pv - pp
                ahe_cur = api["ahe"].get(ref)
                ahe_prev = api["ahe"].get(prev_month(*ref))
                ahe_yoy_prev = api["ahe"].get((ry - 1, rm))
                ahe_mom_rev = round((ahe_cur / ahe_prev - 1) * 100, 1) if (ahe_cur and ahe_prev) else None
                ahe_yoy_rev = round((ahe_cur / ahe_yoy_prev - 1) * 100, 1) if (ahe_cur and ahe_yoy_prev) else None
                api_vals = {
                    "payrollLevelK": pv,
                    "unemploymentRate": api["unemp"].get(ref),
                    "aheLevel": ahe_cur,
                    "aheMomPct": ahe_mom_rev,
                    "aheYoyPct": ahe_yoy_rev,
                    "lfpr": api["lfpr"].get(ref),
                }
            s, tk = zh_texts(ref, parsed, revised)
            item.update({
                "status": "released",
                "releaseUrl": url,
                "sourceVia": rel_via or "bls.gov",
                "archiveSnapshotUrl": rel_arch,
                "payrollChangeK": parsed["payrollChangeK"],
                "payrollChangeRevisedK": revised,
                "unemploymentRate": parsed["unemploymentRate"],
                "aheLevel": parsed["aheLevel"],
                "aheMomPct": parsed["aheMomPct"],
                "aheMomLittleChanged": bool(parsed.get("aheMomLittleChanged")),
                "aheYoyPct": parsed["aheYoyPct"],
                "lfpr": parsed["lfpr"],
                "strength": strength(parsed["payrollChangeK"]),
                "apiLatest": api_vals,
                "summaryZh": s,
                "takeawaysZh": [{"topic": a, "text": b} for a, b in tk],
                "leadEn": parsed["lead"],
                "excerptEn": parsed["excerpt"],
                "revisionsEn": parsed.get("revisionsText"),
            })
        elif due and old.get(rid, {}).get("status") == "released":
            item = dict(old[rid])
            item["stale"] = True
            item["lastError"] = "本次 BLS 新闻稿获取失败，沿用历史缓存"
            stale_ids.append(rid)
        elif due:
            item.update({
                "status": "upcoming",
                "content": "官方已过公布时间，但本次暂未抓取到新闻稿，稍后重试",
                "releaseUrl": url,
                "stale": True,
                "lastError": "已过公布时间但本次未能抓取到 BLS 新闻稿",
            })
            stale_ids.append(rid)
        else:
            item.update({"status": "upcoming", "content": "暂时未公布数据", "releaseUrl": None})
        releases.append(item)

    releases.sort(key=lambda r: r["releaseDate"])
    rel = [r for r in releases if r["status"] == "released"]
    up = [r for r in releases if r["status"] == "upcoming"]
    if not rel:
        log("没有解析到任何已公布报告；保留旧文件")
        if os.path.exists(OUT):
            mark_stale_file("没有解析到任何已公布非农报告")
            return 0
        return 1
    now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
    counts = {str(y): len([r for r in releases if r["year"] == y]) for y in YEARS}
    data = {
        "updatedAt": now.isoformat().replace("+00:00", "Z"),
        "sourceUrl": SCHED_URL,
        "archiveUrl": ARCH_URL,
        "currentReleaseUrl": CURRENT_URL,
        "apiUrl": API_URL,
        "series": SERIES,
        "latestReleasedId": rel[-1]["id"],
        "nextReleaseId": up[0]["id"] if up else None,
        "years": YEARS,
        "counts": counts,
        "strengthThresholds": {"strong": ">=150K", "moderate": "50K–149K", "weak": "<50K"},
        "usedInternetArchive": bool(NOTES or via1 == "internet_archive" or via2 == "internet_archive"),
        "scheduleVia": via1,
        "scheduleArchiveUrl": sched_arch,
        "archiveIndexVia": via2,
        "archiveIndexArchiveUrl": arch_arch,
        "stale": bool(stale_ids or api_err or sched_err),
        "lastError": ("部分新闻稿回退缓存或待抓取：" + ", ".join(stale_ids)) if stale_ids else (("BLS API 获取失败：" + api_err) if api_err else (sched_err or None)),
        "archiveIndexError": arch_err,
        "reusedFromCache": reused_ids,
        "dataAsOf": dt.datetime.now(BJ).date().isoformat(),
        "fetchNotes": sorted(set(NOTES)),
        "releases": releases,
    }
    atomic_write_json(OUT, data, indent=1)
    print("已写入 %s：%s；最新 %s；下次 %s" % (OUT, counts, rel[-1]["id"], data["nextReleaseId"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
