#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成 data/cpi.json：美国 CPI 通胀数据（Consumer Price Index），按公布年份归类 2026 / 2027。

数据来源（仅美国劳工统计局 BLS 官方）：
  - BLS 公共数据 API v1：
      CUSR0000SA0    CPI-U 全部项目，季调   -> 环比
      CUUR0000SA0    CPI-U 全部项目，未季调 -> 同比（12 个月）
      CUSR0000SA0L1E 核心 CPI（剔除食品与能源），季调   -> 核心环比
      CUUR0000SA0L1E 核心 CPI（剔除食品与能源），未季调 -> 核心同比
  - 发布日程：https://www.bls.gov/schedule/news_release/cpi.htm
  - 历史发布存档索引：https://www.bls.gov/bls/news-release/cpi.htm
  - 每期官方新闻稿：https://www.bls.gov/news.release/archives/cpi_MMDDYYYY.htm
  - 最新一期新闻稿：https://www.bls.gov/news.release/cpi.nr0.htm
每期新闻稿 Table A 中的环比/同比（首次公布值）与 API 计算值逐项核对；如不一致，两者都保留并在页面并列展示。
bls.gov 网页对部分自动抓取返回 403 时，改读 Internet Archive 保存的同一 bls.gov 页面快照，并记录快照链接。

仅使用 Python 标准库。关键数据获取失败时保留已有 data/cpi.json（标记 stale）并以 0 退出。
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
from decimal import Decimal, ROUND_HALF_UP
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
if HERE not in sys.path:
    sys.path.insert(0, HERE)
from _common import (  # noqa: E402
    atomic_write_json,
    bls_api_endpoint,
    bls_api_request,
    mark_stale_file as _mark_stale_file,
    read_json,
)

BASE = "https://www.bls.gov"
SCHED_URL = BASE + "/schedule/news_release/cpi.htm"
ARCH_URL = BASE + "/bls/news-release/cpi.htm"
CURRENT_URL = BASE + "/news.release/cpi.nr0.htm"
# [FIX-B3] 原先写死 BLS API v1 在共享 CI IP 易触发匿名限流；改为配置 BLS_API_KEY 时自动走 v2，未配置仍走 v1
API_URL = bls_api_endpoint()
SERIES = {"allSa": "CUSR0000SA0", "allNsa": "CUUR0000SA0", "coreSa": "CUSR0000SA0L1E", "coreNsa": "CUUR0000SA0L1E"}
OUT = os.path.join(ROOT, "data", "cpi.json")
# 动态滚动年份：至少包含 2026，并始终包含当前年份与下一年（2026 年时为 [2026, 2027]，进入 2027 年后自动包含 2028）
NOW_YEAR = dt.datetime.now(dt.timezone.utc).year
YEARS = sorted(set([2026, NOW_YEAR, NOW_YEAR + 1]))
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
ET = ZoneInfo("America/New_York")
BJ = ZoneInfo("Asia/Shanghai")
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
    last = None
    for i in range(tries):
        retry_after = None
        try:
            req = urllib.request.Request(url, data=data, headers=h)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                raw = r.read()
                if raw[:2] == b"\x1f\x8b":
                    raw = gzip.decompress(raw)
                return r.status, raw.decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            if e.code in (403, 404):
                raise
            if e.code == 429 and e.headers:
                ra = e.headers.get("Retry-After")
                if ra and str(ra).strip().isdigit():
                    retry_after = min(30.0, float(int(str(ra).strip())))
            last = e
        except Exception as e:  # 网络/SSL 偶发错误，重试
            last = e
        if i + 1 < tries:
            time.sleep(retry_after if retry_after is not None else (2 + 2 * i))
    raise last


def is_cpi_page(txt):
    return "CONSUMER PRICE INDEX" in txt.upper() or "Consumer Price Index" in txt


_BLS_DIRECT_403 = False  # 本次运行中 bls.gov 一旦返回 403，后续直接走 Internet Archive 快照


def fetch_bls(url):
    """先直接访问 bls.gov；失败时读取 Internet Archive 上同一官方页面的快照。返回 (text, via, archive_url)。"""
    global _BLS_DIRECT_403
    if not _BLS_DIRECT_403:
        try:
            st, txt = _get(url, timeout=20, tries=2)
            if st == 200 and is_cpi_page(txt) and "Access Denied" not in txt[:3000]:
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
            if st == 200 and is_cpi_page(txt) and "Access Denied" not in txt[:3000]:
                NOTES.append("wayback:" + url)
                return txt, "internet_archive", snap_view
            last = RuntimeError("快照内容不是 CPI 页面")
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
    out, missing = {}, {}
    for s in d["Results"]["series"]:
        key = inv.get(s["seriesID"])
        m, miss = {}, {}
        for x in s["data"]:
            if not re.match(r"^M(0[1-9]|1[0-2])$", x["period"]):
                continue
            k = (int(x["year"]), int(x["period"][1:]))
            try:
                m[k] = float(x["value"])
            except ValueError:
                fn = " ".join((f.get("text") or "") for f in x.get("footnotes", []) if f).strip()
                miss[k] = fn or x["value"]
        out[key] = m
        missing[key] = miss
    return out, missing


def r1(x):
    v = float(Decimal(repr(x)).quantize(Decimal("0.1"), rounding=ROUND_HALF_UP))
    return 0.0 if v == 0 else v


def pct(a, b):
    if a is None or b is None or b == 0:
        return None
    return r1((a / b - 1) * 100)


def prev_month(y, m):
    return (y - 1, 12) if m == 1 else (y, m - 1)


def pre_text(page):
    pres = re.findall(r"<pre[^>]*>(.*?)</pre>", page, re.S | re.I)
    if pres:
        t = html.unescape(re.sub(r"<[^>]+>", "", pres[0]))
    else:
        t = html.unescape(re.sub(r"<[^>]+>", "", page))
    return t.replace("\r", "").replace("\xa0", " ")


def paragraphs(t):
    return [re.sub(r"\s+", " ", p).strip() for p in re.split(r"\n\s*\n", t) if p.strip()]


def table_rows(tbl):
    out = []
    for row in re.findall(r"<tr[^>]*>(.*?)</tr>", tbl, re.S):
        cells = [re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", c))).strip()
                 for c in re.findall(r"<t[dh][^>]*>(.*?)</t[dh]>", row, re.S)]
        out.append(cells)
    return out


def to_num(s):
    if s is None:
        return None
    s = s.replace("\u2212", "-").strip()
    try:
        return float(s)
    except ValueError:
        return None


def parse_release(page):
    t = pre_text(page)
    ps = paragraphs(t)
    ti = next((i for i, p in enumerate(ps) if p.upper().startswith("CONSUMER PRICE INDEX")), None)
    if ti is None:
        raise ValueError("未找到新闻稿标题")
    title = ps[ti]
    m = re.search(r"CONSUMER PRICE INDEX\s*[-–—]+\s*([A-Z]+)\s+(\d{4})", title.upper())
    ref = (int(m.group(2)), MONTHS[m.group(1).capitalize()]) if m else None
    emb = re.search(r"8:30 a\.m\. \(ET\)\s+\w+,\s+([A-Z][a-z]+)\.?\s+(\d{1,2}),\s+(\d{4})", t)
    rel_date = None
    if emb:
        mi = MONTHS.get(emb.group(1)) or MON_ABBR.get(emb.group(1)[:3])
        rel_date = dt.date(int(emb.group(3)), mi, int(emb.group(2)))
    excerpt = []
    for p in ps[ti:]:
        core = p.strip("- ").strip()
        if not core:
            continue
        excerpt.append(core)
    res = {"title": title.replace("--", "-"), "ref": ref, "releaseDate": rel_date.isoformat() if rel_date else None,
           "lead": ps[ti + 1] if ti + 1 < len(ps) else "", "excerpt": excerpt}
    # Table A：首次公布的环比 / 同比
    tm = re.search(r'<table[^>]*id="cpi_pressa".*?</table>', page, re.S)
    res["tableA"] = None
    if tm:
        rows = table_rows(tm.group(0))
        ai = next((r for r in rows if r and r[0] == "All items"), None)
        co = next((r for r in rows if r and r[0].startswith("All items less food and energy")), None)
        ta = {}
        if ai and len(ai) >= 3:
            ta["headlineMom"] = to_num(ai[-2]); ta["headlineMomRaw"] = ai[-2]
            ta["headlineYoy"] = to_num(ai[-1]); ta["headlineYoyRaw"] = ai[-1]
        if co and len(co) >= 3:
            ta["coreMom"] = to_num(co[-2]); ta["coreMomRaw"] = co[-2]
            ta["coreYoy"] = to_num(co[-1]); ta["coreYoyRaw"] = co[-1]
        hdr = next((c for r in rows for c in r if "12-mos" in c or "12-month" in c), None)
        ta["yoyHeader"] = hdr
        res["tableA"] = ta
    note = next((p for p in excerpt if "12-month percent changes" in p.lower() and "cannot publish" in p.lower()), None)
    res["missingYoyNote"] = note
    return res


def parse_archive_index(page):
    out = {}
    for href, label in re.findall(r'<a[^>]+href="([^"]+)"[^>]*>(.*?)</a>', page, re.S):
        lab = html.unescape(re.sub(r"<[^>]+>", "", label)).strip()
        m = re.match(r"^([A-Z][a-z]+) (\d{4}) Consumer Price Index$", lab)
        if m and "/news.release/archives/cpi_" in href and href.endswith(".htm"):
            out[(int(m.group(2)), MONTHS[m.group(1)])] = BASE + href[href.find("/news.release"):]
    return out


def parse_schedule(page):
    out = {}
    for row in re.findall(r"<tr[^>]*>(.*?)</tr>", page, re.S):
        cells = [html.unescape(re.sub(r"<[^>]+>", "", c)).strip() for c in re.findall(r"<t[dh][^>]*>(.*?)</t[dh]>", row, re.S)]
        if len(cells) < 3:
            continue
        a = re.match(r"^([A-Z][a-z]+)\s+(\d{4})$", cells[0])
        b = re.match(r"^([A-Z][a-z]+)\.?\s+(\d{1,2}),\s+(\d{4})$", cells[1])
        if a and b:
            mi = MON_ABBR.get(b.group(1)[:3])
            out[(int(a.group(2)), MONTHS[a.group(1)])] = (dt.date(int(b.group(3)), mi, int(b.group(2))), cells[2])
    return out


def beijing(d):
    t = dt.datetime(d.year, d.month, d.day, 8, 30, tzinfo=ET)
    b = t.astimezone(BJ)
    return {"beijingDate": b.strftime("%Y-%m-%d"), "beijingTime": b.strftime("%H:%M"), "beijingIso": b.isoformat(),
            "usTimeZone": t.tzname(), "utcOffsetHours": int(t.utcoffset().total_seconds() // 3600)}


def fp(v):
    if v is None:
        return "—"
    return ("+" if v > 0 else "−" if v < 0 else "") + "%.1f%%" % abs(v)


def zh_texts(ref, v, rel, api_diff):
    mon = "%d年%d月" % ref
    hm, hy, cm, cy = v["headlineMom"], v["headlineYoy"], v["coreMom"], v["coreYoy"]

    def chg(x):
        if x is None:
            return "未能取得"
        if x > 0:
            return "上涨 %.1f%%" % x
        if x < 0:
            return "下降 %.1f%%" % abs(x)
        return "持平（0.0%）"
    parts = []
    if hy is not None:
        parts.append("%s CPI 同比%s，环比%s" % (mon, chg(hy), chg(hm)))
    else:
        parts.append("%s CPI 环比%s，BLS 未公布该月 12 个月同比" % (mon, chg(hm)))
    if cy is not None:
        parts.append("核心 CPI（剔除食品与能源）同比%s，环比%s" % (chg(cy), chg(cm)))
    else:
        parts.append("核心 CPI（剔除食品与能源）环比%s，BLS 未公布该月 12 个月同比" % chg(cm))
    s = "；".join(parts) + "。"
    tk = []
    tk.append(["CPI 同比（12 个月）", ("%s CPI-U 全部项目同比 %s（未季调指数计算）。" % (mon, fp(hy))) if hy is not None
               else "%s 的 12 个月同比：BLS 未公布。" % mon])
    tk.append(["CPI 环比", "%s CPI-U 全部项目季调后环比 %s。" % (mon, fp(hm))])
    tk.append(["核心 CPI 同比", ("核心 CPI 同比 %s。" % fp(cy)) if cy is not None else "核心 CPI 该月 12 个月同比：BLS 未公布。"])
    tk.append(["核心 CPI 环比", "核心 CPI 季调后环比 %s。" % fp(cm)])
    if rel and rel.get("missingYoyNote"):
        tk.append(["同比缺失说明（英文原文）", rel["missingYoyNote"]])
    if api_diff:
        tk.append(["首次公布与 BLS API 当前值差异", "；".join(api_diff) + "。"])
    return s, tk


def cpi_cache_complete(o):
    """缓存月份是否为已核实且完整的已公布数据（可安全复用，不再请求新闻稿）。"""
    if not isinstance(o, dict) or o.get("status") != "released":
        return False
    if o.get("headlineMom") is None and o.get("headlineYoy") is None:
        return False
    if o.get("coreMom") is None and o.get("coreYoy") is None:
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


def reuse_cpi_item(o, ref, api, api_missing):
    """复用缓存的历史已公布月份，并用本次 BLS API 当前值刷新数值与修正差异（不请求新闻稿）。"""
    item = dict(o)
    item.pop("stale", None)
    item.pop("lastError", None)
    if api is None:
        return item
    pm = prev_month(*ref)
    py = (ref[0] - 1, ref[1])
    vals = {
        "headlineMom": pct(api["allSa"].get(ref), api["allSa"].get(pm)),
        "headlineYoy": pct(api["allNsa"].get(ref), api["allNsa"].get(py)),
        "coreMom": pct(api["coreSa"].get(ref), api["coreSa"].get(pm)),
        "coreYoy": pct(api["coreNsa"].get(ref), api["coreNsa"].get(py)),
    }
    # API 中该月指数缺失时保留缓存数值，绝不用空值覆盖已核实数据
    for k in vals:
        if vals[k] is None and item.get(k) is not None:
            vals[k] = item.get(k)
    levels = dict(item.get("indexLevels") or {})
    for k, v in {
        "allSa": api["allSa"].get(ref), "allSaPrev": api["allSa"].get(pm),
        "allNsa": api["allNsa"].get(ref), "allNsaYearAgo": api["allNsa"].get(py),
        "coreSa": api["coreSa"].get(ref), "coreSaPrev": api["coreSa"].get(pm),
        "coreNsa": api["coreNsa"].get(ref), "coreNsaYearAgo": api["coreNsa"].get(py),
    }.items():
        if v is not None:
            levels[k] = v
    initial = item.get("releaseInitial")
    names = {"headlineMom": "CPI 环比", "headlineYoy": "CPI 同比", "coreMom": "核心 CPI 环比", "coreYoy": "核心 CPI 同比"}
    diffs = []
    if initial:
        for k in names:
            a_, b_ = initial.get(k), vals.get(k)
            if a_ is not None and b_ is not None and abs(a_ - b_) >= 0.05:
                diffs.append("%s：新闻稿首次公布 %s，BLS API 当前值 %s" % (names[k], fp(a_), fp(b_)))
            elif a_ is None and b_ is not None:
                diffs.append("%s：新闻稿未列出，BLS API 当前值 %s" % (names[k], fp(b_)))
    miss_note = item.get("yoyUnavailableApiNote")
    if vals["headlineYoy"] is None:
        miss_note = api_missing["allNsa"].get(py) or api_missing["allNsa"].get(ref) or miss_note
    s_, tk = zh_texts(ref, vals, {"missingYoyNote": item.get("yoyUnavailableNoteEn")}, diffs)
    item.update({
        "headlineMom": vals["headlineMom"], "headlineYoy": vals["headlineYoy"],
        "coreMom": vals["coreMom"], "coreYoy": vals["coreYoy"],
        "indexLevels": levels,
        "apiDiffersFromRelease": bool(diffs),
        "apiDiffNotes": diffs,
        "yoyUnavailableApiNote": miss_note,
        "summaryZh": s_,
        "takeawaysZh": [{"topic": a, "text": b} for a, b in tk],
    })
    return item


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


def archive_url_for_date(d):
    return BASE + "/news.release/archives/cpi_%02d%02d%04d.htm" % (d.month, d.day, d.year)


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
                cached_schedule[(int(o0["refYear"]), int(o0["refMonth"]))] = (
                    dt.date.fromisoformat(o0["releaseDate"]),
                    o0.get("releaseTimeEt") or "08:30",
                )
            except Exception:
                pass
    latest_old_id = latest_released_id(old)
    next_cached_d = next_release_date_after(latest_old_id, old, cached_schedule) if latest_old_id else None
    cached_years = {d.year for d, _ in cached_schedule.values()}
    skip_bls_pages = bool(
        latest_old_id
        and cpi_cache_complete(old.get(latest_old_id))
        and next_cached_d is not None
        and next_cached_d > today_et
        and all(y in cached_years for y in YEARS)
    )

    schedule = {}
    via1 = old_doc.get("scheduleVia") if isinstance(old_doc, dict) else None
    sched_arch = old_doc.get("scheduleArchiveUrl") if isinstance(old_doc, dict) else None
    archives = {}
    via2 = old_doc.get("archiveIndexVia") if isinstance(old_doc, dict) else None
    arch_arch = old_doc.get("archiveIndexArchiveUrl") if isinstance(old_doc, dict) else None
    current = None
    via3 = old_doc.get("currentReleaseVia") if isinstance(old_doc, dict) else None
    cur_arch = old_doc.get("currentReleaseArchiveUrl") if isinstance(old_doc, dict) else None

    if skip_bls_pages:
        schedule = dict(cached_schedule)
        log("CPI 处于发布间隔期（最新 %s 完整，下期 %s 尚未到来）：跳过 BLS/Wayback 网页抓取，仅调用 BLS API 刷新数值" % (latest_old_id, next_cached_d))
    else:
        try:
            sched_page, via1, sched_arch = fetch_bls(SCHED_URL)
            schedule = parse_schedule(sched_page)
        except Exception as e:
            if cached_schedule:
                log("日程获取失败：%s；回退使用已有缓存日程（%d 条）并继续刷新 BLS API" % (e, len(cached_schedule)))
                schedule = dict(cached_schedule)
            else:
                log("日程获取失败：%s；保留旧文件" % e)
                if os.path.exists(OUT):
                    mark_stale_file("BLS CPI 发布日程获取失败：%s" % e)
                    return 0
                return 1
        if not schedule:
            if cached_schedule:
                log("未能解析发布日程；回退使用已有缓存日程（%d 条）" % len(cached_schedule))
                schedule = dict(cached_schedule)
            else:
                log("未能解析发布日程；保留旧文件")
                if os.path.exists(OUT):
                    mark_stale_file("未能解析 BLS CPI 发布日程")
                    return 0
                return 1
        try:
            arch_page, via2, arch_arch = fetch_bls(ARCH_URL)
            archives = parse_archive_index(arch_page)
        except Exception as e:
            log("存档索引获取失败：%s（继续，按日程日期定位存档新闻稿）" % e)
        try:
            cur_page, via3, cur_arch = fetch_bls(CURRENT_URL)
            current = parse_release(cur_page)
        except Exception as e:
            log("最新新闻稿获取失败：%s" % e)
    try:
        api, api_missing = fetch_api()
    except Exception as e:
        log("BLS API 获取失败：%s；保留旧文件" % e)
        if os.path.exists(OUT):
            mark_stale_file("BLS 公共数据 API 获取失败：%s" % e)
            return 0
        return 1

    refs = set()
    for (ry, rm), (d, _) in schedule.items():
        if d.year in YEARS:
            refs.add((ry, rm))
    for (ry, rm), url in archives.items():
        m = re.search(r"cpi_(\d{2})(\d{2})(\d{4})\.htm", url)
        if m and int(m.group(3)) in YEARS:
            refs.add((ry, rm))
    if current and current.get("ref") and current.get("releaseDate") and int(current["releaseDate"][:4]) in YEARS:
        refs.add(tuple(current["ref"]))

    # 缓存中的已公布月份也纳入，避免日程/存档索引缺失时丢失历史月份
    for rid0, o0 in old.items():
        if isinstance(o0, dict) and o0.get("status") == "released" and o0.get("refYear") and o0.get("refMonth"):
            refs.add((int(o0["refYear"]), int(o0["refMonth"])))
    latest_old_id = latest_released_id(old)
    reused_ids = []

    releases, stale_ids = [], []
    for ref in sorted(refs):
        ry, rm = ref
        rid = "cpi-%d%02d" % ref
        item = {"id": rid, "refYear": ry, "refMonth": rm, "refLabel": "%d年%d月" % ref, "title": "%d年%d月 CPI" % ref}
        # 已公布且完整的历史月份（非最新一期）：直接复用缓存，不请求 bls.gov / Internet Archive；
        # 数值仍用本次 BLS API 当前值刷新。最新一期照常重新抓取以反映可能的修正。
        o_it = old.get(rid)
        cpi_hist_reuse = cpi_cache_complete(o_it) and rid != latest_old_id and o_it.get("releaseDate") and \
            dt.date.fromisoformat(o_it["releaseDate"]) <= today_et
        cpi_latest_reuse = between_releases(rid, o_it, latest_old_id, old, schedule, today_et, cpi_cache_complete)
        if cpi_latest_reuse:
            log("%s 为最新一期且缓存完整，下一次公布日 %s 尚未到来：复用已核实新闻稿（数值仍用 BLS API 刷新）" % (rid, next_release_date_after(latest_old_id, old, schedule)))
        if cpi_hist_reuse or cpi_latest_reuse:
            releases.append(reuse_cpi_item(o_it, ref, api, api_missing))
            reused_ids.append(rid)
            continue
        parsed, rel_via, rel_arch, url = None, None, None, None
        sched_d = schedule[ref][0] if ref in schedule else None
        candidates = []
        if ref in archives:
            candidates.append(archives[ref])
        if sched_d and sched_d <= today_et:
            u = archive_url_for_date(sched_d)
            if u not in candidates:
                candidates.append(u)
        if current and current.get("ref") and tuple(current["ref"]) == ref:
            candidates.append(CURRENT_URL)
        for u in candidates:
            try:
                if u == CURRENT_URL:
                    parsed, rel_via, rel_arch = current, via3, cur_arch
                else:
                    page, rel_via, rel_arch = fetch_bls(u)
                    parsed = parse_release(page)
                if parsed.get("ref") and tuple(parsed["ref"]) != ref:
                    log("新闻稿 %s 所属月份 %s 与 %s 不符，跳过" % (u, parsed.get("ref"), ref))
                    parsed = None
                    continue
                url = u
                break
            except Exception as e:
                log("新闻稿获取失败 %s: %s" % (u, e))
        rel_d = None
        if parsed and parsed.get("releaseDate"):
            rel_d = dt.date.fromisoformat(parsed["releaseDate"])
        elif sched_d:
            rel_d = sched_d
        elif ref in archives:
            m = re.search(r"cpi_(\d{2})(\d{2})(\d{4})\.htm", archives[ref])
            rel_d = dt.date(int(m.group(3)), int(m.group(1)), int(m.group(2)))
        if rel_d is None:
            continue
        if sched_d and sched_d != rel_d:
            log("注意：%s 日程日期 %s 与新闻稿日期 %s 不一致" % (rid, sched_d, rel_d))
        item.update({"releaseDate": rel_d.isoformat(), "releaseTimeEt": "08:30",
                     "usDateText": "%d 年 %d 月 %d 日" % (rel_d.year, rel_d.month, rel_d.day),
                     "beijing": beijing(rel_d), "year": rel_d.year,
                     "scheduleConfirmed": ref in schedule or ref in archives or bool(parsed)})
        released = rel_d <= today_et and parsed is not None
        if released:
            pm = prev_month(*ref)
            py = (ry - 1, rm)
            vals = {
                "headlineMom": pct(api["allSa"].get(ref), api["allSa"].get(pm)),
                "headlineYoy": pct(api["allNsa"].get(ref), api["allNsa"].get(py)),
                "coreMom": pct(api["coreSa"].get(ref), api["coreSa"].get(pm)),
                "coreYoy": pct(api["coreNsa"].get(ref), api["coreNsa"].get(py)),
            }
            levels = {
                "allSa": api["allSa"].get(ref), "allSaPrev": api["allSa"].get(pm),
                "allNsa": api["allNsa"].get(ref), "allNsaYearAgo": api["allNsa"].get(py),
                "coreSa": api["coreSa"].get(ref), "coreSaPrev": api["coreSa"].get(pm),
                "coreNsa": api["coreNsa"].get(ref), "coreNsaYearAgo": api["coreNsa"].get(py),
            }
            ta = parsed.get("tableA") or {}
            initial = {k: ta.get(k) for k in ("headlineMom", "headlineYoy", "coreMom", "coreYoy")} if ta else None
            names = {"headlineMom": "CPI 环比", "headlineYoy": "CPI 同比", "coreMom": "核心 CPI 环比", "coreYoy": "核心 CPI 同比"}
            diffs = []
            if initial:
                for k in names:
                    a_, b_ = initial.get(k), vals.get(k)
                    if a_ is not None and b_ is not None and abs(a_ - b_) >= 0.05:
                        diffs.append("%s：新闻稿首次公布 %s，BLS API 当前值 %s" % (names[k], fp(a_), fp(b_)))
                    elif a_ is None and b_ is not None:
                        diffs.append("%s：新闻稿未列出，BLS API 当前值 %s" % (names[k], fp(b_)))
            miss_note = None
            if vals["headlineYoy"] is None:
                miss_note = api_missing["allNsa"].get(py) or api_missing["allNsa"].get(ref)
            s, tk = zh_texts(ref, vals, parsed, diffs)
            item.update({
                "status": "released",
                "releaseUrl": url,
                "sourceVia": rel_via or "bls.gov",
                "archiveSnapshotUrl": rel_arch,
                "headlineMom": vals["headlineMom"], "headlineYoy": vals["headlineYoy"],
                "coreMom": vals["coreMom"], "coreYoy": vals["coreYoy"],
                "indexLevels": levels,
                "releaseInitial": initial,
                "releaseTableYoyHeader": ta.get("yoyHeader") if ta else None,
                "apiDiffersFromRelease": bool(diffs),
                "apiDiffNotes": diffs,
                "yoyUnavailableNoteEn": parsed.get("missingYoyNote"),
                "yoyUnavailableApiNote": miss_note,
                "summaryZh": s,
                "takeawaysZh": [{"topic": a, "text": b} for a, b in tk],
                "leadEn": parsed["lead"],
                "excerptEn": parsed["excerpt"],
            })
        elif rel_d <= today_et and old.get(rid, {}).get("status") == "released":
            item = dict(old[rid])
            item["stale"] = True
            item["lastError"] = "本次 BLS 新闻稿获取失败，沿用历史缓存"
            stale_ids.append(rid)
        elif rel_d <= today_et:
            # 已过公布日但新闻稿取不到，且无缓存：不补数
            item.update({"status": "upcoming", "content": "暂时未公布数据", "releaseUrl": None,
                         "stale": True, "lastError": "已过公布日但 BLS 新闻稿获取失败"})
            stale_ids.append(rid)
        else:
            item.update({"status": "upcoming", "content": "暂时未公布数据", "releaseUrl": None})
        releases.append(item)

    releases.sort(key=lambda r: r["releaseDate"])
    rel = [r for r in releases if r["status"] == "released"]
    up = [r for r in releases if r["status"] == "upcoming"]
    if not rel:
        log("没有解析到任何已公布 CPI；保留旧文件")
        if os.path.exists(OUT):
            mark_stale_file("没有解析到任何已公布 CPI 新闻稿")
            return 0
        return 1
    now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
    counts = {str(y): len([r for r in releases if r["year"] == y]) for y in YEARS}
    used_ia = bool(NOTES)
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
        "usedInternetArchive": used_ia,
        "scheduleVia": via1,
        "scheduleArchiveUrl": sched_arch,
        "archiveIndexVia": via2,
        "archiveIndexArchiveUrl": arch_arch,
        "currentReleaseVia": via3,
        "currentReleaseArchiveUrl": cur_arch,
        "stale": bool(stale_ids),
        "lastError": ("部分新闻稿回退缓存或获取失败：" + ", ".join(stale_ids)) if stale_ids else None,
        "dataAsOf": dt.datetime.now(BJ).date().isoformat(),
        "fetchNotes": sorted(set(NOTES)),
        "reusedFromCache": reused_ids,
        "releases": releases,
    }
    atomic_write_json(OUT, data, indent=1)
    print("已写入 %s：%s；最新 %s；下次 %s" % (OUT, counts, rel[-1]["id"], data["nextReleaseId"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
