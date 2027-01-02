#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成 data/pce.json：美国 PCE 通胀数据（Personal Consumption Expenditures Price Index），按公布年份归类 2026 / 2027。

数据来源（仅美国经济分析局 BEA 官方，以及美联储圣路易斯分行 FRED 转载的 BEA 序列用于交叉核对）：
  - BEA 官方发布日程：
      2026 全年日程  https://www.bea.gov/news/schedule/full
      2027 全年日程  https://www.bea.gov/news/schedule/next-year
      BEA 机器可读发布日期 https://apps.bea.gov/API/signup/release_dates.json （交叉核对）
  - 每期官方新闻稿 "Personal Income and Outlays, <月份 年份>"：
      https://www.bea.gov/news/<年>/personal-income-and-outlays-<月份>-<年>   （链接取自 BEA 日程页）
    新闻稿正文给出该期首次公布的 PCE 与核心 PCE（剔除食品与能源）环比、同比。
  - BEA 官方 NIPA 月度数据表（Section 2 全部表格，XLSX）：
      https://apps.bea.gov/national/Release/XLS/Survey/Section2All_xls.xlsx
      Table 2.8.4 价格指数（2017=100，季调）：第 1 行 PCE（DPCERG）、第 25 行 PCE excluding food and energy（DPCCRG）
      Table 2.8.7 环比、Table 2.8.11 第 32 / 37 行 12 个月同比（BEA 官方公布的百分比，用于核对由指数计算的结果）
  - FRED（BEA 来源）：PCEPI（PCE 价格指数）、PCEPILFE（核心 PCE 价格指数），仅用于交叉核对；FRED 偶发 403/超时时如实记录，不影响 BEA 数据。
bea.gov 网页若对自动抓取返回 403，则改读 Internet Archive 保存的同一 bea.gov 页面快照，并记录 viaInternetArchive 与快照链接。

仅使用 Python 标准库。关键数据获取失败时保留已有 data/pce.json（标记 stale）并以 0 退出。
"""
import concurrent.futures
import datetime as dt
import html
import io
import json
import os
import re
import subprocess
import sys
import threading
import time
import zipfile
import xml.etree.ElementTree as ET
from decimal import Decimal, ROUND_HALF_UP
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
if HERE not in sys.path:
    sys.path.insert(0, HERE)
from _common import (  # noqa: E402
    atomic_write_json,
    http_get_bytes,
    mark_stale_file as _mark_stale_file,
    read_json,
)

BASE = "https://www.bea.gov"
SCHED_URL = BASE + "/news/schedule"
FULL_2026_URL = BASE + "/news/schedule/full"
FULL_2027_URL = BASE + "/news/schedule/next-year"
RD_JSON_URL = "https://apps.bea.gov/API/signup/release_dates.json"
NIPA_XLSX_URL = "https://apps.bea.gov/national/Release/XLS/Survey/Section2All_xls.xlsx"
NIPA_PAGE_URL = "https://apps.bea.gov/iTable/?reqid=19&step=2&isuri=1&categories=survey"
FRED = {"headline": "PCEPI", "core": "PCEPILFE"}
FRED_CSV = "https://fred.stlouisfed.org/graph/fredgraph.csv?id=%s"
OUT = os.path.join(ROOT, "data", "pce.json")
ET_TZ = ZoneInfo("America/New_York")
BJ = ZoneInfo("Asia/Shanghai")
# 动态滚动年份（按美东时间 ET，与 CPI/NFP/FOMC 保持一致）：至少包含 2026，并始终包含当前年份与下一年
NOW_YEAR = dt.datetime.now(ET_TZ).year
YEARS = sorted(set([2026, NOW_YEAR, NOW_YEAR + 1]))
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
MONTHS = {m: i + 1 for i, m in enumerate(["January", "February", "March", "April", "May", "June", "July",
                                          "August", "September", "October", "November", "December"])}
NOTES = []
NOTES_LOCK = threading.Lock()


def log(*a):
    print(*a, file=sys.stderr)


def _get(url, timeout=30, tries=2, binary=False):
    h = {"User-Agent": UA, "Accept": "*/*", "Accept-Language": "en-US,en;q=0.9"}
    status, raw = http_get_bytes(url, headers=h, timeout=timeout, tries=tries, backoff=1.5)
    return status, (raw if binary else raw.decode("utf-8", "replace"))


def fetch_bea(url, marker):
    """先直接访问 bea.gov；失败时读取 Internet Archive 上同一官方页面的快照。返回 (text, via, archive_url)。"""
    try:
        st, txt = _get(url, timeout=25, tries=2)
        if st == 200 and marker.lower() in txt.lower():
            return txt, "bea.gov", None
    except Exception as e:
        log("bea.gov 直接访问失败 %s: %s" % (url, e))
    # [FIX-P0] 使用当前 UTC 时间戳，避免 /web/{YEAR}id_/ 被 Wayback 重定向至当年 1 月 1 日旧快照
    wb_ts = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d%H%M%S")
    snap_raw = "https://web.archive.org/web/%sid_/" % wb_ts + url
    snap_view = "https://web.archive.org/web/%s/" % wb_ts + url
    last = None
    for i in range(2):
        try:
            st, txt = _get(snap_raw, timeout=35, tries=1)
            if st == 200 and marker.lower() in txt.lower():
                with NOTES_LOCK:
                    NOTES.append("wayback:" + url)
                return txt, "internet_archive", snap_view
            last = RuntimeError("快照内容不是预期的 BEA 页面")
        except Exception as e:
            last = e
        if i + 1 < 2:
            time.sleep(2)
    raise RuntimeError("无法获取 %s（%s）" % (url, last))


def clean(s):
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", s))).strip()


# ------------------------------------------------------------------ schedule
def parse_schedule(page, year):
    """解析 BEA 全年日程中的 Personal Income and Outlays 行。返回列表。"""
    out = []
    for row in re.findall(r"<tr[^>]*>(.*?)</tr>", page, re.S):
        if "Personal Income and Outlays," not in row:
            continue
        dm = re.search(r'class="release-date">\s*([A-Z][a-z]+)\s+(\d{1,2})\s*<', row)
        tm = re.search(r'<small class="text-muted">\s*(\d{1,2}):(\d{2})\s*(AM|PM)\s*</small>', row)
        tm_title = re.search(r'class="release-title[^"]*"[^>]*>(.*?)</td>', row, re.S)
        href = re.search(r'href="(/news/\d{4}/personal-income-and-outlays[^"]*)"', row)
        if not (dm and tm and tm_title):
            continue
        mon_num = MONTHS.get(dm.group(1))
        if not mon_num:
            continue
        title = clean(tm_title.group(1))
        hh = int(tm.group(1)) % 12 + (12 if tm.group(3) == "PM" else 0)
        try:
            d = dt.date(year, mon_num, int(dm.group(2)))
        except ValueError:
            continue
        refs = parse_refs(title)
        out.append({"releaseDate": d, "timeEt": "%02d:%s" % (hh, tm.group(2)), "title": title, "refs": refs,
                    "url": BASE + href.group(1) if href else None, "year": year})
    return out


def parse_refs(title):
    m = re.match(r"^Personal Income and Outlays,\s*(.+)$", title)
    if not m:
        return []
    s = m.group(1).strip()
    ym = re.search(r"(\d{4})\s*$", s)
    if not ym:
        return []
    y = int(ym.group(1))
    names = re.findall(r"[A-Z][a-z]+", s[:ym.start()])
    return [(y, MONTHS[n]) for n in names if n in MONTHS]


def ref_label(refs):
    if len(refs) == 1:
        return "%d年%d月" % refs[0]
    if len(refs) == 2 and refs[0][0] == refs[1][0]:
        return "%d年%d月和%d月" % (refs[0][0], refs[0][1], refs[1][1])
    return "和".join("%d年%d月" % r for r in refs)


# ------------------------------------------------------------------ BEA NIPA tables (XLSX, stdlib)
NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
      "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships"}


def col_idx(ref):
    m = re.match(r"[A-Z]+", str(ref or ""))
    if not m:
        return None
    n = 0
    for ch in m.group(0):
        n = n * 26 + ord(ch) - 64
    return n - 1


def read_xlsx_sheet(blob, sheet_name):
    with zipfile.ZipFile(io.BytesIO(blob)) as z:
        wb = ET.fromstring(z.read("xl/workbook.xml"))
        rels = ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))
        rmap = {r.get("Id"): r.get("Target") for r in rels}
        target = None
        for s in wb.find("m:sheets", NS):
            if s.get("name") == sheet_name:
                target = rmap[s.get("{%s}id" % NS["r"])]
        if not target:
            raise KeyError(sheet_name)
        path = target.lstrip("/")
        if not path.startswith("xl/"):
            path = "xl/" + path
        shared = []
        if "xl/sharedStrings.xml" in z.namelist():
            ss = ET.fromstring(z.read("xl/sharedStrings.xml"))
            for si in ss.findall("m:si", NS):
                shared.append("".join(t.text or "" for t in si.iter("{%s}t" % NS["m"])))
        sheet_xml = z.read(path)
    rows = []
    for row in ET.fromstring(sheet_xml).iter("{%s}row" % NS["m"]):
        cells = {}
        next_ci = 0
        for c in row.findall("m:c", NS):
            v = c.find("m:v", NS)
            if c.get("t") == "s" and v is not None:
                val = shared[int(v.text)]
            elif c.get("t") == "inlineStr":
                val = "".join(t.text or "" for t in c.iter("{%s}t" % NS["m"]))
            else:
                val = v.text if v is not None else None
            ci = col_idx(c.get("r"))
            if ci is None:
                ci = next_ci
            next_ci = ci + 1
            cells[ci] = val
        rows.append([cells.get(i) for i in range(max(cells) + 1)] if cells else [])
    return rows


def num(x):
    if x is None:
        return None
    try:
        return float(str(x).replace(",", ""))
    except ValueError:
        return None


def table_series(blob, sheet, codes):
    rows = read_xlsx_sheet(blob, sheet)
    meta = {"title": rows[0][0] if rows and rows[0] else None}
    for r in rows[:7]:
        if r and r[0] and str(r[0]).startswith("Data published"):
            meta["published"] = str(r[0]).replace("Data published", "").strip()
        if r and r[0] and str(r[0]).startswith("Monthly data from"):
            meta["range"] = str(r[0])
    hi = next((i for i, r in enumerate(rows) if r and r[0] == "Line"), None)
    if hi is None:
        raise ValueError("NIPA sheet %s 缺少 Line 表头行" % sheet)
    hdr = rows[hi]
    out = {}
    for r in rows[hi + 1:]:
        if len(r) > 2 and r[2] in codes:
            m = {}
            for i in range(3, len(hdr)):
                k = hdr[i]
                mm = re.match(r"^(\d{4})M(\d{2})$", str(k or ""))
                if mm and i < len(r):
                    m[(int(mm.group(1)), int(mm.group(2)))] = num(r[i])
            out[r[2]] = m
    for c in codes:
        if c not in out:
            raise KeyError("%s 中未找到序列 %s" % (sheet, c))
    return out, meta


def fetch_nipa():
    st, blob = _get(NIPA_XLSX_URL, timeout=120, binary=True)
    if st != 200 or blob[:2] != b"PK":
        raise RuntimeError("BEA NIPA XLSX 下载失败")
    idx, meta = table_series(blob, "T20804-M", ["DPCERG", "DPCCRG"])
    mom, _ = table_series(blob, "T20807-M", ["DPCERGM", "DPCCRGM"])
    yoy, _ = table_series(blob, "T20811-M", ["BPCERO", "BPCCRO"])
    return {"headlineIdx": idx["DPCERG"], "coreIdx": idx["DPCCRG"],
            "headlineMomTbl": mom["DPCERGM"], "coreMomTbl": mom["DPCCRGM"],
            "headlineYoyTbl": yoy["BPCERO"], "coreYoyTbl": yoy["BPCCRO"], "meta": meta}


def _fetch_fred_one(sid):
    url = FRED_CSV % sid
    txt = None
    try:
        _st, txt = _get(url, timeout=20, tries=1)
    except Exception:
        try:
            p = subprocess.run(["curl", "-s", "--http1.1", "-A", "curl/8.0", "--max-time", "25", url],
                               check=False, capture_output=True, timeout=30)
            if p.returncode == 0:
                txt = p.stdout.decode("utf-8", "replace")
        except Exception:
            txt = None
    if not txt or not txt.startswith("observation_date"):
        return None
    m = {}
    for line in txt.splitlines()[1:]:
        parts = line.split(",")
        if len(parts) < 2:
            continue
        y, mo, _ = parts[0].split("-")
        m[(int(y), int(mo))] = num(parts[1])
    return m


def fetch_fred():
    """FRED 交叉核对（可选，并发抓取）。FRED 对部分客户端返回 403，失败时返回 None 并记录。"""
    out = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        futs = {key: pool.submit(_fetch_fred_one, sid) for key, sid in FRED.items()}
        for key, fut in futs.items():
            try:
                res = fut.result()
            except Exception:
                res = None
            if res is None:
                return None
            out[key] = res
    return out


# ------------------------------------------------------------------ math
def r1(x):
    v = float(Decimal(repr(x)).quantize(Decimal("0.1"), rounding=ROUND_HALF_UP))
    return 0.0 if v == 0 else v


def pct(a, b):
    if a is None or b is None or b == 0:
        return None
    return r1((a / b - 1) * 100)


def prev_month(y, m):
    return (y - 1, 12) if m == 1 else (y, m - 1)


# ------------------------------------------------------------------ release parsing
def page_paragraphs(page):
    t = re.sub(r"<script.*?<\/script>|<style.*?</style>", "", page, flags=re.S | re.I)
    t = re.sub(r"</p>|</h\d>|</tr>|</li>|<br\s*/?>", "\n\n", t, flags=re.I)
    t = html.unescape(re.sub(r"<[^>]+>", " ", t)).replace("\xa0", " ")
    return [re.sub(r"\s+", " ", p).strip() for p in re.split(r"\n\s*\n", t) if p.strip()]


def chg_val(word, val):
    v = float(val)
    if word.lower().startswith("decrease"):
        return -v
    if word.lower().startswith("unchanged") or word.lower().startswith("no change"):
        return 0.0
    return v


CORE_RE = r"excluding food and energy"


def parse_single(text, ref):
    mon = [k for k, v in MONTHS.items() if v == ref[1]][0]
    res = {}
    m = re.search(r"From the preceding month, the PCE price index for " + mon + r" (increased|decreased) ([\d.]+) percent\s*\.\s*Excluding food and energy, the PCE price index (?:also )?(increased|decreased) ([\d.]+) percent", text)
    if m:
        res["headlineMom"], res["coreMom"] = chg_val(m.group(1), m.group(2)), chg_val(m.group(3), m.group(4))
    else:
        m = re.search(r"From the preceding month, the PCE price index for " + mon + r" was unchanged", text)
        if m:
            res["headlineMom"] = 0.0
    m = re.search(r"From the same month one year ago, the PCE price index for " + mon + r" (increased|decreased) ([\d.]+) percent\s*\.\s*Excluding food and energy, the PCE price index (?:also )?(increased|decreased) ([\d.]+) percent from one year ago", text)
    if m:
        res["headlineYoy"], res["coreYoy"] = chg_val(m.group(1), m.group(2)), chg_val(m.group(3), m.group(4))
    return res


def parse_combined(text, refs):
    """合并发布（如 October and November 2025）：仅处理正文明确写出的形式，解析不到则留空，不推算。"""
    out = {r: {} for r in refs}
    mons = [[k for k, v in MONTHS.items() if v == r[1]][0] for r in refs]
    if len(refs) == 2:
        both = "in both " + mons[0] + " and " + mons[1]
        m = re.search(r"From the preceding month, the PCE price index (increased|decreased) ([\d.]+) percent " + both + r"\.\s*Excluding food and energy, the PCE price index (?:also )?(increased|decreased) ([\d.]+) percent in both months", text)
        if m:
            for r in refs:
                out[r]["headlineMom"], out[r]["coreMom"] = chg_val(m.group(1), m.group(2)), chg_val(m.group(3), m.group(4))
        m = re.search(r"From the same month one year ago, the PCE price index (increased|decreased) ([\d.]+) percent in " + mons[0] + r", followed by an (increase|decrease) of ([\d.]+) percent in " + mons[1] + r"\.\s*Excluding food and energy, the PCE price index (?:also )?(increased|decreased) ([\d.]+) percent followed by an (increase|decrease) of ([\d.]+) percent", text)
        if m:
            out[refs[0]]["headlineYoy"], out[refs[1]]["headlineYoy"] = chg_val(m.group(1), m.group(2)), chg_val(m.group(3), m.group(4))
            out[refs[0]]["coreYoy"], out[refs[1]]["coreYoy"] = chg_val(m.group(5), m.group(6)), chg_val(m.group(7), m.group(8))
    return out


def parse_release(page, refs):
    ps = page_paragraphs(page)
    ei = next((i for i, p in enumerate(ps) if p.upper().startswith("EMBARGOED UNTIL RELEASE")), None)
    if ei is None:
        raise ValueError("未找到新闻稿发布时间行")
    ti = next((i for i in range(ei, min(ei + 5, len(ps))) if ps[i].startswith("Personal Income and Outlays")), None)
    if ti is None:
        raise ValueError("未找到新闻稿标题")
    end = next((i for i in range(ti + 1, len(ps)) if ps[i].startswith("Technical Notes")), len(ps))
    excerpt = ps[ei:end]
    emb = ps[ei]
    m = re.search(r"RELEASE AT\s+(\d{1,2}):(\d{2})\s*([ap])\.?\s*m\.?\s*\(?\s*(E[DS]T)\)?\s*,?\s*(?:[A-Z][a-z]+day,?\s+)?([A-Z][a-z]+)\s+(\d{1,2}),\s+(\d{4})", emb, re.I)
    rel_date, rel_time = None, None
    if m:
        hh = int(m.group(1)) % 12 + (12 if m.group(3).lower() == "p" else 0)
        rel_time = "%02d:%s" % (hh, m.group(2))
        rel_date = dt.date(int(m.group(7)), MONTHS[m.group(5)], int(m.group(6)))
    title = ps[ti]
    title_refs = parse_refs(title)
    flat = " ".join(ps[ti:end])
    if len(title_refs) >= 2:
        initial = parse_combined(flat, title_refs)
    elif title_refs:
        initial = {title_refs[0]: parse_single(flat, title_refs[0])}
    else:
        initial = {}
    notes = []
    full = " ".join(ps[ei:])
    if "imputed missing BLS" in full or "geometric mean" in full:
        k = full.find("October Prices")
        seg = full[k:k + 900] if k >= 0 else ""
        notes.append(seg.strip() if seg else "BEA 新闻稿注明部分价格为 BEA 估算值。")
    xlsx = re.search(r'href="(/sites/default/files/[^"]+\.xlsx)"', page)
    pdf = re.search(r'href="(/sites/default/files/[^"]+\.pdf)"', page)
    return {"title": title, "refs": title_refs, "releaseDate": rel_date.isoformat() if rel_date else None,
            "releaseTime": rel_time, "embargo": emb, "excerpt": excerpt, "initial": initial, "notes": notes,
            "xlsxUrl": BASE + xlsx.group(1) if xlsx else None, "pdfUrl": BASE + pdf.group(1) if pdf else None,
            "lead": ps[ti + 1] if ti + 1 < len(ps) else ""}


def beijing(d, hhmm):
    hh, mm = [int(x) for x in hhmm.split(":")]
    t = dt.datetime(d.year, d.month, d.day, hh, mm, tzinfo=ET_TZ)
    b = t.astimezone(BJ)
    return {"beijingDate": b.strftime("%Y-%m-%d"), "beijingTime": b.strftime("%H:%M"), "beijingIso": b.isoformat(),
            "usTimeZone": t.tzname(), "utcOffsetHours": int(t.utcoffset().total_seconds() // 3600)}


def fp(v):
    if v is None:
        return "—"
    return ("+" if v > 0 else "−" if v < 0 else "") + "%.1f%%" % abs(v)


def chg(x):
    if x is None:
        return "未能取得"
    if x > 0:
        return "上涨 %.1f%%" % x
    if x < 0:
        return "下降 %.1f%%" % abs(x)
    return "持平（0.0%）"


NAMES = {"headlineMom": "PCE 物价指数环比", "headlineYoy": "PCE 物价指数同比", "coreMom": "核心 PCE 环比", "coreYoy": "核心 PCE 同比"}
KEYS = ["headlineMom", "headlineYoy", "coreMom", "coreYoy"]


def zh_texts(months):
    parts, tk = [], []
    for mo in months:
        mon = mo["refLabel"]
        v = mo["latest"]
        ini = mo.get("initial") or {}
        s = "%s PCE 物价指数同比%s，环比%s；核心 PCE（剔除食品与能源）同比%s，环比%s" % (
            mon, chg(v["headlineYoy"]), chg(v["headlineMom"]), chg(v["coreYoy"]), chg(v["coreMom"]))
        diffs = mo.get("revisionNotes") or []
        if diffs:
            s += "（与首次公布值不同：" + "；".join("%s首次公布 %s" % (d["name"], fp(d["initial"])) for d in diffs) + "）"
        parts.append(s)
        tk.append(["%s PCE 物价指数" % mon, "%s PCE 物价指数同比 %s，季调后环比 %s（BEA 最新修正值）。" % (mon, fp(v["headlineYoy"]), fp(v["headlineMom"]))])
        tk.append(["%s 核心 PCE" % mon, "核心 PCE（剔除食品与能源）同比 %s，季调后环比 %s（BEA 最新修正值）。核心 PCE 是美联储观察的重要通胀指标，美联储 2%% 通胀目标以 PCE 物价指数衡量。" % (fp(v["coreYoy"]), fp(v["coreMom"]))])
        if ini:
            same = not diffs
            tk.append(["%s 新闻稿首次公布值" % mon, "PCE 环比 %s、同比 %s；核心 PCE 环比 %s、同比 %s。%s" % (
                fp(ini.get("headlineMom")), fp(ini.get("headlineYoy")), fp(ini.get("coreMom")), fp(ini.get("coreYoy")),
                "与 BEA 最新修正值一致。" if same else "BEA 此后对数据进行了修正，最新修正值见上方。")])
    return "。".join(parts) + "。", tk


def mark_stale_file(err_msg):
    _mark_stale_file(OUT, err_msg, indent=1)


def _reuse_cached_release(cached, url, refs, release_date, today_et):
    """历史已发布且超过 14 天的 BEA 新闻稿原文与首次公布值不可变，可直接复用（最新修正值仍由每次新鲜拉取的 NIPA 表重算）。"""
    if not isinstance(cached, dict) or cached.get("status") != "released" or cached.get("stale"):
        return None
    if not url or cached.get("releaseUrl") != url:
        return None
    if (today_et - release_date).days <= 14:
        return None
    if not cached.get("excerptEn") or not cached.get("releaseTitleEn"):
        return None
    old_months = cached.get("months")
    if not isinstance(old_months, list) or not old_months:
        return None
    initial = {}
    cached_refs = []
    for mo in old_months:
        if not isinstance(mo, dict) or "refYear" not in mo or "refMonth" not in mo:
            return None
        key = (int(mo["refYear"]), int(mo["refMonth"]))
        cached_refs.append(key)
        if isinstance(mo.get("initial"), dict):
            initial[key] = mo["initial"]
    if sorted(cached_refs) != sorted(refs):
        return None
    parsed = {
        "title": cached.get("releaseTitleEn"),
        "refs": cached_refs,
        "releaseDate": cached.get("releaseDate"),
        "releaseTime": cached.get("releaseTimeEt"),
        "embargo": cached.get("embargoEn"),
        "excerpt": cached.get("excerptEn"),
        "initial": initial,
        "notes": cached.get("releaseNotesEn") or [],
        "xlsxUrl": cached.get("histXlsxUrl"),
        "pdfUrl": cached.get("pdfUrl"),
        "lead": "",
    }
    return parsed, cached.get("sourceVia") or "bea.gov", cached.get("archiveSnapshotUrl")


def validate_schedule_rows(rows, expected_year):
    """校验单年 PCE 日程页是否真实属于 expected_year，拦截 Wayback 旧年快照或周末错位日期。"""
    if not rows:
        return False, "未解析到 Personal Income and Outlays"
    ref_years = [int(ry) for r in rows for (ry, _rm) in (r.get("refs") or [])]
    if ref_years and max(ref_years) < expected_year:
        return (
            False,
            "日程参考月份最大年份为 %d（小于目标年份 %d），疑似 Wayback 返回去年旧日程" % (max(ref_years), expected_year),
        )
    weekend = [r["releaseDate"].isoformat() for r in rows if r["releaseDate"].weekday() >= 5]
    if weekend:
        return False, "存在周末发布日 %s（疑似年份偏移）" % weekend[:3]
    for r in rows:
        d = r["releaseDate"]
        rys = [int(ry) for (ry, _rm) in (r.get("refs") or [])]
        if rys and (d.year - max(rys) > 1 or min(rys) > d.year):
            return False, "发布日 %s 与参考月份年份 %s 跨年错位" % (d.isoformat(), rys)
    return True, ""


def main():
    now_et = dt.datetime.now(ET_TZ)
    today_et = now_et.date()
    old = {}
    if os.path.exists(OUT):
        old_doc = read_json(OUT, {})
        old = {r["id"]: r for r in (old_doc.get("releases") if isinstance(old_doc, dict) else []) if isinstance(r, dict) and "id" in r}
    sched, sched_meta = [], {}
    year_to_url = {}
    sched_errs = []
    # [FIX-H11][FIX-P1] 并发且独立拉取当年与下一年日程：下一年日程尚未公布或失败时仅告警并沿用缓存，绝不阻断当年 PCE 刷新
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        sched_futs = [
            (fallback_y, u, pool.submit(fetch_bea, u, "Personal Income and Outlays"))
            for fallback_y, u in ((NOW_YEAR, FULL_2026_URL), (NOW_YEAR + 1, FULL_2027_URL))
        ]
        for fallback_y, u, fut in sched_futs:
            try:
                page, via, arch = fut.result()
                ym = re.search(r"<h1[^>]*>[^<]*?(20\d{2})\s+News\s+Release\s+Schedule", page, re.I) or re.search(r"<title[^>]*>[^<]*?(20\d{2})[^<]*Schedule", page, re.I)
                y = int(ym.group(1)) if ym else fallback_y
                rows = parse_schedule(page, y)
                ok_rows, bad_reason = validate_schedule_rows(rows, y)
                if not ok_rows:
                    raise RuntimeError("%d 年日程校验未通过（%s）" % (y, bad_reason))
                if str(y) in sched_meta:
                    log("跳过重复年份 %d 日程（%s，已由主日程页覆盖）" % (y, u))
                    continue
                year_to_url[y] = u
                sched_meta[str(y)] = {"url": u, "via": via, "archiveUrl": arch, "count": len(rows)}
                sched.extend(rows)
            except Exception as e:
                log("%d 年日程获取失败（%s）：%s；尝试沿用缓存日程" % (fallback_y, u, e))
                sched_errs.append("%d年日程：%s" % (fallback_y, e))
    # 先合并旧缓存中属 YEARS 的历史已公布期及失败年份预告期，再做 rd_check（避免跨年或单年失败清空预告与误判 rd_check）
    failed_years = set()
    for err_s in sched_errs:
        m_fy = re.match(r"^(\d{4})年", err_s)
        if m_fy:
            failed_years.add(int(m_fy.group(1)))
    sched_ids = {"pce-" + s["releaseDate"].strftime("%Y%m%d") for s in sched}
    for rid0, o0 in old.items():
        if rid0 in sched_ids or not isinstance(o0, dict):
            continue
        if o0.get("year") not in YEARS or not o0.get("releaseDate"):
            continue
        keep_from_cache = (o0.get("status") == "released") or (o0.get("year") in failed_years) or (not sched)
        if not keep_from_cache:
            continue
        try:
            d0 = dt.date.fromisoformat(o0["releaseDate"])
            refs0 = [(int(m["year"]), int(m["month"])) for m in (o0.get("refMonths") or []) if "year" in m and "month" in m]
            if not refs0:
                continue
            # 自愈保护：剔除历史上因跨年偏移写入的周末发布日或参考月跨年错位缓存
            ref_ys = [ry for (ry, _rm) in refs0]
            if d0.weekday() >= 5 or (d0.year - max(ref_ys) > 1) or (min(ref_ys) > d0.year):
                log("丢弃异常缓存日程 %s（release=%s, refs=%s）" % (rid0, d0.isoformat(), refs0))
                continue
            sched.append({
                "releaseDate": d0,
                "timeEt": o0.get("releaseTimeEt") or "08:30",
                "title": o0.get("scheduleTitle") or o0.get("releaseTitleEn") or o0.get("title") or "",
                "refs": refs0,
                "url": o0.get("releaseUrl"),
                "year": d0.year,
            })
            sched_ids.add(rid0)
        except Exception:
            continue
    sched.sort(key=lambda s: s["releaseDate"])
    if not sched:
        err_txt = "；".join(sched_errs) or "BEA 发布日程获取失败"
        log("日程获取全部失败且无可用缓存：%s；保留旧文件" % err_txt)
        if os.path.exists(OUT):
            mark_stale_file("BEA 发布日程获取失败：%s" % err_txt)
            return 0
        return 1

    # 并发拉取：BEA 机器可读发布日期 + NIPA 月度表 XLSX + FRED 交叉核对
    def _fetch_rd():
        _st, txt = _get(RD_JSON_URL, timeout=25, tries=2)
        return json.loads(txt)

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        fut_rd = pool.submit(_fetch_rd)
        fut_nipa = pool.submit(fetch_nipa)
        fut_fred = pool.submit(fetch_fred)

        rd_check = {"url": RD_JSON_URL, "ok": None, "note": None}
        try:
            rd = fut_rd.result().get("Personal Income and Outlays", {}).get("release_dates", [])
            rd_dates = sorted({dt.datetime.fromisoformat(x).astimezone(ET_TZ).date().isoformat() for x in rd})
            mine = sorted(s["releaseDate"].isoformat() for s in sched)
            rd_in = [d for d in rd_dates if int(d[:4]) in YEARS]
            rd_check["ok"] = rd_in == mine
            rd_check["dates"] = rd_in
            if not rd_check["ok"]:
                rd_check["note"] = "BEA 机器可读发布日期与日程页不一致：日程页 %s；机器可读 %s" % (mine, rd_in)
                log(rd_check["note"])
        except Exception as e:
            rd_check["note"] = "BEA 机器可读发布日期获取失败：%s" % e
        try:
            nipa = fut_nipa.result()
        except Exception as e:
            log("BEA NIPA 数据表获取失败：%s；保留旧文件" % e)
            if os.path.exists(OUT):
                mark_stale_file("BEA NIPA 月度数据表（Table 2.8.4）获取失败：%s" % e)
                return 0
            return 1
        try:
            fred = fut_fred.result()
        except Exception:
            fred = None

    fred_status = {"checked": fred is not None, "mismatches": []}
    if fred is None:
        fred_status["note"] = "本次 FRED CSV 获取失败（FRED 对自动访问偶发返回 403 或超时），未做 FRED 交叉核对；指数水平以 BEA 官方 Table 2.8.4 为准。"
    else:
        for key, series in (("headline", "headlineIdx"), ("core", "coreIdx")):
            for k, v in nipa[series].items():
                if k[0] >= 2024 and v is not None:
                    fv = fred[key].get(k)
                    if fv is None or abs(fv - v) > 0.0005:
                        fred_status["mismatches"].append("%s %dM%02d: BEA %s / FRED %s" % (FRED[key], k[0], k[1], v, fv))
        fred_status["note"] = "FRED PCEPI / PCEPILFE 与 BEA Table 2.8.4 逐月核对一致。" if not fred_status["mismatches"] else "FRED 与 BEA Table 2.8.4 存在差异。"

    releases, stale_ids = [], []

    def _guess_bea_url(s_item):
        refs_l = s_item.get("refs") or []
        if not refs_l:
            return None
        mon_names = {v: k.lower() for k, v in MONTHS.items()}
        slug_parts = [mon_names.get(m, "") for _, m in refs_l if mon_names.get(m)]
        if not slug_parts:
            return None
        y_slug = refs_l[-1][0]
        rel_y = s_item["releaseDate"].year
        if len(slug_parts) == 1:
            return "%s/news/%d/personal-income-and-outlays-%s-%d" % (BASE, rel_y, slug_parts[0], y_slug)
        return "%s/news/%d/personal-income-and-outlays-%s-%d" % (BASE, rel_y, "-and-".join(slug_parts), y_slug)

    # 先筛选可复用的历史不可变新闻稿，其余新发布/近14天/缺失项并发抓取
    prefetched = {}
    to_fetch = []
    reused_cnt = 0
    for s in sched:
        d = s["releaseDate"]
        rid = "pce-" + d.strftime("%Y%m%d")
        release_dt = dt.datetime(d.year, d.month, d.day, int(s["timeEt"][:2]), int(s["timeEt"][3:]), tzinfo=ET_TZ)
        if now_et < release_dt:
            continue
        if not s["url"]:
            s["url"] = _guess_bea_url(s)
        if not s["url"]:
            continue
        hit = _reuse_cached_release(old.get(rid), s["url"], s["refs"], d, today_et)
        if hit is not None:
            prefetched[rid] = hit
            reused_cnt += 1
        else:
            to_fetch.append((rid, s["url"], s["refs"]))

    if to_fetch:
        def _dl_one(url, refs):
            page, rel_via, rel_arch = fetch_bea(url, "Personal Income and Outlays")
            return parse_release(page, refs), rel_via, rel_arch

        with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, len(to_fetch))) as pool:
            fmap = {rid: (url, pool.submit(_dl_one, url, refs)) for rid, url, refs in to_fetch}
            for rid, (url, fut) in fmap.items():
                try:
                    prefetched[rid] = fut.result()
                except Exception as e:
                    log("新闻稿获取失败 %s: %s" % (url, e))
    log("PCE 新闻稿：复用历史缓存 %d 篇，本次并发拉取 %d 篇" % (reused_cnt, len(to_fetch)))

    for s in sched:
        d = s["releaseDate"]
        rid = "pce-" + d.strftime("%Y%m%d")
        refs = s["refs"]
        item = {"id": rid, "year": d.year, "releaseDate": d.isoformat(), "releaseTimeEt": s["timeEt"],
                "usDateText": "%d 年 %d 月 %d 日" % (d.year, d.month, d.day), "beijing": beijing(d, s["timeEt"]),
                "scheduleTitle": s["title"], "refMonths": [{"year": a, "month": b} for a, b in refs],
                "refLabel": ref_label(refs), "title": ref_label(refs) + " PCE",
                "scheduleUrl": year_to_url.get(d.year, FULL_2026_URL if d.year == NOW_YEAR else FULL_2027_URL)}
        release_dt = dt.datetime(d.year, d.month, d.day, int(s["timeEt"][:2]), int(s["timeEt"][3:]), tzinfo=ET_TZ)
        due = now_et >= release_dt
        parsed, rel_via, rel_arch = prefetched.get(rid, (None, None, None))
        url = s["url"]
        if due and parsed is None and not url:
            # 日程页未附链接时，按 BEA 新闻稿 URL 规则尝试
            pass
        if parsed and parsed.get("releaseDate") and parsed["releaseDate"] != d.isoformat():
            log("注意：%s 日程日期 %s 与新闻稿日期 %s 不一致" % (rid, d, parsed["releaseDate"]))
            item["releaseDateMismatch"] = {"schedule": d.isoformat(), "release": parsed["releaseDate"]}
        if parsed and parsed.get("refs") and [tuple(x) for x in refs] != [tuple(x) for x in parsed["refs"]]:
            log("注意：%s 日程所属月份 %s 与新闻稿 %s 不一致" % (rid, refs, parsed["refs"]))
        if due and parsed:
            months = []
            for ref in refs:
                pm = prev_month(*ref)
                py = (ref[0] - 1, ref[1])
                h, c = nipa["headlineIdx"], nipa["coreIdx"]
                latest = {"headlineMom": pct(h.get(ref), h.get(pm)), "headlineYoy": pct(h.get(ref), h.get(py)),
                          "coreMom": pct(c.get(ref), c.get(pm)), "coreYoy": pct(c.get(ref), c.get(py))}
                tbl = {"headlineMom": nipa["headlineMomTbl"].get(ref), "headlineYoy": nipa["headlineYoyTbl"].get(ref),
                       "coreMom": nipa["coreMomTbl"].get(ref), "coreYoy": nipa["coreYoyTbl"].get(ref)}
                tbl_diff = [NAMES[k] for k in KEYS if latest[k] is not None and tbl[k] is not None and abs(latest[k] - tbl[k]) >= 0.05]
                ini = parsed["initial"].get(ref) or {}
                ini = {k: ini.get(k) for k in KEYS} if ini else None
                rev = []
                if ini:
                    for k in KEYS:
                        if ini.get(k) is not None and latest[k] is not None and abs(ini[k] - latest[k]) >= 0.05:
                            rev.append({"key": k, "name": NAMES[k], "initial": ini[k], "latest": latest[k]})
                months.append({
                    "refYear": ref[0], "refMonth": ref[1], "refLabel": "%d年%d月" % ref,
                    "latest": latest,
                    "beaTablePercents": tbl,
                    "beaTableDiffers": tbl_diff,
                    "indexLevels": {"headline": h.get(ref), "headlinePrev": h.get(pm), "headlineYearAgo": h.get(py),
                                    "core": c.get(ref), "corePrev": c.get(pm), "coreYearAgo": c.get(py)},
                    "initial": ini,
                    "revised": bool(rev),
                    "revisionNotes": rev,
                    "dataAvailable": latest["headlineYoy"] is not None,
                })
            summ, tk = zh_texts(months)
            last = months[-1]
            item.update({
                "status": "released",
                "releaseUrl": url,
                "sourceVia": rel_via or "bea.gov",
                "viaInternetArchive": rel_via == "internet_archive",
                "archiveSnapshotUrl": rel_arch,
                "releaseTitleEn": parsed["title"],
                "embargoEn": parsed["embargo"],
                "months": months,
                "headlineMom": last["latest"]["headlineMom"], "headlineYoy": last["latest"]["headlineYoy"],
                "coreMom": last["latest"]["coreMom"], "coreYoy": last["latest"]["coreYoy"],
                "revised": any(m["revised"] for m in months),
                "summaryZh": summ,
                "takeawaysZh": [{"topic": a, "text": b} for a, b in tk],
                "releaseNotesEn": parsed["notes"],
                "histXlsxUrl": parsed["xlsxUrl"],
                "pdfUrl": parsed["pdfUrl"],
                "excerptEn": parsed["excerpt"],
            })
        elif due and old.get(rid, {}).get("status") == "released":
            item = dict(old[rid])
            item["stale"] = True
            item["lastError"] = "本次 BEA 新闻稿获取失败，沿用历史缓存"
            stale_ids.append(rid)
        elif due:
            item.update({"status": "upcoming", "content": "暂时未公布数据", "releaseUrl": url,
                         "stale": True, "lastError": "已过公布时间但 BEA 新闻稿获取失败"})
            stale_ids.append(rid)
        else:
            item.update({"status": "upcoming", "content": "暂时未公布数据", "releaseUrl": None})
        releases.append(item)

    rel = [r for r in releases if r["status"] == "released"]
    up = [r for r in releases if r["status"] == "upcoming"]
    if not rel:
        log("没有解析到任何已公布 PCE；保留旧文件")
        if os.path.exists(OUT):
            mark_stale_file("没有解析到任何已公布 PCE 新闻稿")
            return 0
        return 1
    now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
    counts = {str(y): len([r for r in releases if r["year"] == y]) for y in YEARS}
    used_ia = bool(NOTES)
    err_parts = []
    if sched_errs:
        err_parts.append("日程抓取部分失败（已沿用缓存）：" + "；".join(sched_errs))
    if stale_ids:
        err_parts.append("部分新闻稿回退缓存或获取失败：" + ", ".join(stale_ids))
    data = {
        "updatedAt": now.isoformat().replace("+00:00", "Z"),
        "sourceUrl": SCHED_URL,
        "schedule2026Url": FULL_2026_URL,
        "schedule2027Url": FULL_2027_URL,
        "releaseDatesJsonUrl": RD_JSON_URL,
        "nipaXlsxUrl": NIPA_XLSX_URL,
        "nipaPageUrl": NIPA_PAGE_URL,
        "fredUrls": {k: FRED_CSV % v for k, v in FRED.items()},
        "nipaMeta": nipa["meta"],
        "scheduleMeta": sched_meta,
        "releaseDatesCheck": rd_check,
        "fredCrossCheck": fred_status,
        "latestReleasedId": rel[-1]["id"],
        "nextReleaseId": up[0]["id"] if up else None,
        "years": YEARS,
        "counts": counts,
        "releasedCounts": {str(y): len([r for r in rel if r["year"] == y]) for y in YEARS},
        "usedInternetArchive": used_ia,
        "stale": bool(stale_ids or sched_errs),
        "lastError": "；".join(err_parts) if err_parts else None,
        "dataAsOf": dt.datetime.now(BJ).date().isoformat(),
        "fetchNotes": sorted(set(NOTES)),
        "releases": releases,
    }
    atomic_write_json(OUT, data, indent=1)
    print("已写入 %s：%s；已公布 %s；最新 %s；下次 %s" % (OUT, counts, data["releasedCounts"], rel[-1]["id"], data["nextReleaseId"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
