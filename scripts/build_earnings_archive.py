#!/usr/bin/env python3
"""生成 data/earnings_archive.json —— 按公司分类的财报档案（财报卡片 + 详情弹窗数据）。

数据来源（全部为真实数据，脚本不生成任何数字）：
  data/stocks.json        看板追踪的 5 只股票逐季财报（营收、同比、利润、EPS、毛利率）与人工整理的最新季中文分析
  data/sec_filings.json   SEC EDGAR 公告快照（表格、提交日期、报告期、accession number、主文档名）
  data/sec_xbrl_core.json SEC 官方 XBRL 核心科目（营收、净利润、稀释 EPS、经营现金流、现金），只含默认追踪美股；
                          缺少某家公司时再从 data/sec_xbrl_shards/<首字母>.json 分片读取
  SEC EDGAR 申报目录 index.json（可选，联网时读取 8-K 附件 99.1 业绩新闻稿的确切文件名；失败时用内置的已核实文件名）

SEC 原文链接格式：https://www.sec.gov/Archives/edgar/data/<CIK>/<accession 去横线>/<文件名>
SK 海力士原文链接为公司官方英文新闻中心 news.skhynix.com 的业绩新闻稿。
"""
import json
import os
import re
import sys
import time
import urllib.request
from datetime import date, datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
if HERE not in sys.path:
    sys.path.insert(0, HERE)
from _common import atomic_write_json, http_get_bytes, read_json, sec_user_agent  # noqa: E402

DATA = os.path.join(ROOT, "data")
OUT = os.path.join(DATA, "earnings_archive.json")
# [FIX-B3] 统一从 _common.sec_user_agent() 读取合规 SEC UA（优先环境变量 SEC_USER_AGENT）
SEC_UA = sec_user_agent()

DEFAULT_ORDER = ["NVDA", "INTC", "ORCL", "000660.KS", "TSLA", "SPCX"]


def tracked_order():
    """从 data/config.json 读取默认追踪股顺序（单一事实源），缺失时回退 DEFAULT_ORDER。"""
    cfg = read_json(os.path.join(DATA, "config.json"), None)
    wl = (cfg.get("watchlist") if isinstance(cfg, dict) else None) or []
    tickers = [str(w.get("ticker")).strip() for w in wl if isinstance(w, dict) and w.get("ticker")]
    return tickers or list(DEFAULT_ORDER)


ORDER = tracked_order()
COMPANY_EN = {"NVDA": "NVIDIA Corporation", "INTC": "Intel Corporation", "ORCL": "Oracle Corporation",
              "000660.KS": "SK hynix Inc.", "TSLA": "Tesla, Inc.", "SPCX": "Space Exploration Technologies Corp."}

# 8-K 业绩公告附件 99.1（业绩新闻稿 / 股东信）的确切文件名，已于 2026-12-21 通过 SEC 申报目录核实
EXHIBITS = {
    "0001045810-25-000228": "q3fy26pr.htm",
    "0001045810-26-000019": "q4fy26pr.htm",
    "0001045810-26-000051": "q1fy27pr.htm",
    "0001045810-26-000073": "q2fy27pr.htm",
    "0001045810-26-000088": "q3fy27pr.htm",
    "0000050863-26-000009": "q425earningsrelease.htm",
    "0000050863-26-000077": "q126earningsrelease.htm",
    "0000050863-26-000155": "q226earningsrelease.htm",
    "0000050863-26-000188": "q326earningsrelease.htm",
    "0001193125-26-100148": "orcl-ex99_1.htm",
    "0001193125-26-265848": "orcl-ex99_1.htm",
    "0001193125-26-387905": "orcl-ex99_1.htm",
    "0001193125-26-495937": "orcl-ex99_1.htm",
    "0001628280-26-003837": "exhibit991.htm",
    "0001628280-26-026551": "exhibit991.htm",
    "0001628280-26-049213": "exhibit991.htm",
    "0001628280-26-066738": "exhibit9914.htm",
}

SK_URLS = {
    "2025 Q4": "https://news.skhynix.com/en/sk-hynix-announces-fy25-financial-results/",
    "FY25": "https://news.skhynix.com/en/sk-hynix-announces-fy25-financial-results/",
    "2026 Q1": "https://news.skhynix.com/en/q1-2026-business-results/",
    "2026 Q2": "https://news.skhynix.com/en/q2-2026-business-results/",
    "2026 Q3": "https://news.skhynix.com/en/q3-2026-business-results/",
}
SK_TITLES = {
    "2025 Q4": "SK hynix Announces FY25 Financial Results",
    "FY25": "SK hynix Announces FY25 Financial Results",
    "2026 Q1": "SK hynix Announces 1Q26 Financial Results",
    "2026 Q2": "SK hynix Announces 2Q26 Financial Results",
    "2026 Q3": "SK hynix Announces 3Q26 Financial Results",
}
SK_DATES = {"2025 Q4": "2026-01-28", "FY25": "2026-01-28", "2026 Q1": "2026-04-23", "2026 Q2": "2026-07-29", "2026 Q3": "2026-10-28"}


def load(name):
    return read_json(os.path.join(DATA, name))


def sec_url(cik, acc, doc):
    return "https://www.sec.gov/Archives/edgar/data/%d/%s/%s" % (int(cik), acc.replace("-", ""), doc)


_EXHIBIT_CACHE = {}
_LAST_SEC_REQ_TS = 0.0
SEC_MIN_INTERVAL = 0.15  # SEC EDGAR 限速 <= 10 req/s，保守留出 150ms 间隔


def fetch_exhibit(cik, acc):
    # [FIX-B3] 原先无缓存/无节流/无重试，且失败只 print 未写入 FETCH_ERRORS 导致 stale 恒为 False；
    # 改为按 (cik, acc) 去重缓存、节流退避，失败时记录到 FETCH_ERRORS 使 stale 真正生效
    global _LAST_SEC_REQ_TS
    key = (str(cik), str(acc))
    if key in _EXHIBIT_CACHE:
        return _EXHIBIT_CACHE[key]
    wait = SEC_MIN_INTERVAL - (time.monotonic() - _LAST_SEC_REQ_TS)
    if wait > 0:
        time.sleep(wait)
    try:
        url = "https://www.sec.gov/Archives/edgar/data/%d/%s/index.json" % (int(cik), acc.replace("-", ""))
        _LAST_SEC_REQ_TS = time.monotonic()
        _, raw = http_get_bytes(
            url,
            headers={"User-Agent": SEC_UA, "Accept-Encoding": "gzip, deflate", "Accept": "application/json"},
            timeout=30,
            tries=3,
            backoff=1.5,
        )
        items = json.loads(raw.decode("utf-8", "replace"))["directory"]["item"]
        names = [i["name"] for i in items if i["name"].lower().endswith((".htm", ".html")) and "index" not in i["name"]]
        cand = [n for n in names if any(k in n.lower() for k in ("ex99", "ex-99", "exhibit99", "pr.htm", "earningsrelease"))]
        res = cand[0] if cand else None
        _EXHIBIT_CACHE[key] = res
        return res
    except Exception as e:  # noqa
        print("[archive] index fetch failed", acc, e)
        FETCH_ERRORS.append("%s (%s)" % (acc, e))
        _EXHIBIT_CACHE[key] = None
        return None


def usd_b(v):
    if v is None:
        return "—"
    b = v / 1e9
    sign = "−" if b < 0 else ""
    return "%s$%.1fB" % (sign, abs(b)) if abs(b) >= 1 else "%s$%.0fM" % (sign, abs(v) / 1e6)


def usd_yi(v):
    """中文：亿美元"""
    if v is None:
        return "—"
    b = v / 1e8
    return ("−" if b < 0 else "") + ("%.1f" % abs(b) if abs(b) < 100 else "%.0f" % abs(b)) + " 亿美元"


def pct(a, b):
    if a is None or not b:
        return None
    return (a - b) / abs(b) * 100


def pct_s(p):
    if p is None:
        return "—"
    return ("+" if p > 0 else "−" if p < 0 else "") + "%.1f%%" % abs(p)


FETCH_ERRORS = []


def load_sec_xbrl():
    """读取默认追踪美股的 SEC XBRL：优先 data/sec_xbrl_core.json，缺公司时补读对应分片；
    兼容旧的单体 data/sec_xbrl.json（若仍存在）。"""
    core_path = os.path.join(DATA, "sec_xbrl_core.json")
    if os.path.exists(core_path):
        doc = read_json(core_path)
    elif os.path.exists(os.path.join(DATA, "sec_xbrl.json")):
        return load("sec_xbrl.json")
    else:
        doc = {"ciks": {}}
    ciks = dict(doc.get("ciks") or {})
    stocks = {s["ticker"]: s for s in load("stocks.json")["stocks"]}
    order = tracked_order()
    for sym in order:
        cik = ((stocks.get(sym) or {}).get("secFilings") or {}).get("cik")
        if not cik or cik in ciks:
            continue
        k = sym[:1].upper()
        k = k if "A" <= k <= "Z" else "other"
        sp = os.path.join(DATA, "sec_xbrl_shards", k + ".json")
        if os.path.exists(sp):
            ciks.update((read_json(sp) or {}).get("ciks") or {})
    doc["ciks"] = ciks
    missing = [sym for sym in order if sym != "000660.KS" and ((stocks.get(sym) or {}).get("secFilings") or {}).get("cik") not in ciks]
    if missing:
        print("[archive] warning: no XBRL data for", ", ".join(missing))
    return doc


def main():
    FETCH_ERRORS.clear()
    _EXHIBIT_CACHE.clear()
    stocks = {s["ticker"]: s for s in load("stocks.json")["stocks"]}
    sec_filings_doc = load("sec_filings.json")
    sec_xbrl_doc = load_sec_xbrl()
    filings = sec_filings_doc["ciks"]
    xbrl = sec_xbrl_doc["ciks"]
    online = "--offline" not in sys.argv

    companies = []
    for sym in tracked_order():
        s = stocks.get(sym)
        if not s:
            continue
        if sym == "000660.KS":
            companies.append(build_sk(s, online))
        else:
            comp = build_us(sym, s, filings, xbrl, online)
            if comp:
                companies.append(comp)

    now_utc = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    out = {
        "updatedAt": now_utc,
        "dataAsOf": now_utc[:10],
        "stale": bool(FETCH_ERRORS),
        "lastError": ("部分 SEC 附件索引抓取失败：" + "；".join(FETCH_ERRORS[:3])) if FETCH_ERRORS else None,
        "sources": {
            "usXbrl": {"name": "SEC EDGAR XBRL", "url": "https://www.sec.gov/edgar/searchedgar/companysearch", "updatedAt": sec_xbrl_doc.get("updatedAt") or now_utc},
            "usFilings": {"name": "SEC EDGAR 公告", "url": "https://www.sec.gov/edgar/searchedgar/companysearch", "updatedAt": sec_filings_doc.get("updatedAt") or now_utc},
            "krNewsroom": {"name": "SK hynix Newsroom", "url": "https://news.skhynix.com/en/", "updatedAt": now_utc},
        },
        "note": "按公司分类的财报档案。美股季度与全年核心财务数字直接取自 SEC EDGAR 官方 XBRL（data/sec_xbrl_core.json / data/sec_xbrl_shards/）与 SEC 公告；SK 海力士数字取自公司官方英文新闻中心（news.skhynix.com）。英文原文摘录附官网原件链接。",
        "companies": companies,
    }
    # [FIX-H12] 统一使用 _common.atomic_write_json 原子写盘
    atomic_write_json(OUT, out, indent=1)
    for c in companies:
        print("[archive]", c["symbol"], len(c["reports"]), [r["category"] + ":" + r["period"] for r in c["reports"]])


# ------------------------------------------------------------------ helpers
def filing_rows(filings, cik, fallback_rows=None):
    rec = (filings or {}).get(cik)
    if isinstance(rec, dict) and rec.get("f"):
        return rec["f"]
    return list(fallback_rows or [])


def find_filing(rows, form, period_end=None, filed=None, item=None):
    for r in rows:
        if r[0] != form:
            continue
        if period_end and r[2] != period_end:
            continue
        if filed and r[1] != filed:
            continue
        if item and item not in (r[5] or ""):
            continue
        return r
    return None


def xbrl_row(x, end, kind):
    for r in x.get(kind, []):
        if r[0] == end:
            return r
    return None


def xbrl_quarter_or_derived(x, end, is_q4=False):
    """优先取 SEC XBRL 离散季度；若为 Q4 且 XBRL 仅披露全年 10-K，则尝试用全年减前三季推算。"""
    if not end:
        return None, False
    xr = xbrl_row(x, end, "q")
    if xr:
        return xr, False
    if not is_q4:
        return None, False
    ann = xbrl_row(x, end, "a")
    if not ann:
        return None, False
    from datetime import date as _date
    try:
        end_d = _date.fromisoformat(end)
    except Exception:
        return None, False
    prev_qs = []
    for r in x.get("q", []):
        try:
            qd = _date.fromisoformat(r[0])
        except Exception:
            continue
        diff = (end_d - qd).days
        if 50 <= diff <= 300:
            prev_qs.append(r)
    if len(prev_qs) == 3 and all(r[2] is not None for r in prev_qs) and ann[2] is not None:
        q4_rev = ann[2] - sum(r[2] for r in prev_qs)
        q4_ni = (ann[3] - sum(r[3] for r in prev_qs)) if (ann[3] is not None and all(r[3] is not None for r in prev_qs)) else None
        q4_ocf = (ann[5] - sum(r[5] for r in prev_qs)) if (ann[5] is not None and all(r[5] is not None for r in prev_qs)) else None
        return [end, "", q4_rev, q4_ni, None, q4_ocf, ann[6], "10-K", ann[8], 1], True
    return None, False


def xbrl_prev_year(x, end, kind):
    if not end:
        return None
    try:
        ed = date.fromisoformat(str(end)[:10])
    except ValueError:
        return None
    best, best_gap = None, None
    for r in x.get(kind, []):
        try:
            rd = date.fromisoformat(str(r[0])[:10])
        except Exception:
            continue
        days = (ed - rd).days
        if 330 <= days <= 400:
            gap = abs(days - 365)
            if best_gap is None or gap < best_gap:
                best, best_gap = r, gap
    return best


def fmt_yi(v):
    return ("{:,.1f}".format(v)).replace("-", "−")


def money_zh(t):
    return str(t).replace("-", "−")


def metric(label, value, sub=None):
    d = {"label": label, "value": value}
    if sub:
        d["sub"] = sub
    return d


def fin_row(label, value, label_en, value_en):
    return {"label": label, "value": value, "labelEn": label_en, "valueEn": value_en}


def fmt_margin(m):
    return "%.1f%%" % m if (isinstance(m, (int, float)) and not isinstance(m, bool)) else "—"


def q_num_usd(q):
    return q["revenue"]


# ------------------------------------------------------------------ US companies
def auto_quarter_text(en, label, end, xr, prev):
    rev_s = usd_yi(xr[2]) if xr and xr[2] is not None else "—"
    ni_s = usd_yi(xr[3]) if xr and xr[3] is not None else "—"
    yoy = pct(xr[2], prev[2]) if (xr and prev and xr[2] is not None and prev[2]) else None
    yoy_s = ("，同比 " + pct_s(yoy)) if yoy is not None else ""
    eps_s = ("，稀释 EPS $%.2f" % xr[4]) if (xr and xr[4] is not None) else ""
    return {
        "headline": "%s 营收 %s%s，净利润 %s。" % (label, rev_s, yoy_s, ni_s),
        "summary": "基于 SEC EDGAR 官方 XBRL 自动整理（报告期截至 %s）：营收 %s%s，净利润 %s%s。" % (end, rev_s, yoy_s, ni_s, eps_s),
        "highlights": ["SEC XBRL 营收：%s%s。" % (rev_s, yoy_s), "SEC XBRL 净利润：%s%s。" % (ni_s, eps_s)],
        "en": ["%s quarterly figures from SEC EDGAR XBRL (period ended %s): Revenue %s, Net income %s." % (en, end, usd_b(xr[2]) if xr else "—", usd_b(xr[3]) if xr else "—")],
        "enRelease": ["%s Form 8-K earnings release (period ended %s)." % (en, end)],
        "releaseTitle": "%s Form 8-K Earnings Release (%s)" % (en, label),
        "_auto": True,
    }


def build_us(sym, s, filings, xbrl, online):
    sec_info = s.get("secFilings") or {}
    cik = sec_info.get("cik")
    if not cik:
        return None
    rows = filing_rows(filings, cik, sec_info.get("filings"))
    x = xbrl.get(cik, {})
    zh = s.get("name") or sym
    en = COMPANY_EN.get(sym) or sec_info.get("name") or zh
    profit_col = s.get("profitCol") or "净利润"
    margin_col = s.get("marginCol") or "毛利率"
    quarters = s.get("quarters") or []

    end_map = PERIOD_END.get(sym) or {}
    q4_known = Q4_LABELS.get(sym) or set()
    reports = []

    # ---- 季报：最近 4 个季度（核心财务数字直接取自 SEC XBRL）
    for q in quarters:
        label = q["label"]
        end = end_map.get(label) or q.get("end")
        is_q4 = _is_q4(sym, label)
        tenq = find_filing(rows, "10-Q", period_end=end) if not is_q4 else find_filing(rows, "10-K", period_end=end)
        if is_q4 and label not in q4_known and not tenq:
            tenq = None
        eightk = earnings_8k(rows, sym, label, end)
        xr, q4_derived = xbrl_quarter_or_derived(x, end, is_q4)
        prev = xbrl_prev_year(x, end, "q")
        reports.append(quarter_card(sym, zh, en, cik, s, q, label, end, is_q4, tenq, eightk, xr, prev, q4_derived, online))

    # ---- 年报：最新 10-K
    annual = build_annual(sym, zh, en, cik, s, rows, x)
    if annual:
        reports.append(annual)

    # ---- 业绩快报：最近 4 次 8-K（Item 2.02）业绩公告
    for q in quarters:
        label = q["label"]
        end = end_map.get(label) or q.get("end")
        eightk = earnings_8k(rows, sym, label, end)
        if not eightk:
            continue
        is_q4 = _is_q4(sym, label)
        xr, q4_derived = xbrl_quarter_or_derived(x, end, is_q4)
        prev = xbrl_prev_year(x, end, "q")
        reports.append(release_card(sym, zh, en, cik, s, q, label, end, eightk, xr, prev, q4_derived, online))

    reports.sort(key=lambda r: (r["sortDate"], {"quarterly": 1, "annual": 2, "earnings_release": 0}[r["category"]]), reverse=True)
    for r in reports:
        r.pop("sortDate", None)
    return {"symbol": sym, "companyZh": zh, "companyEn": en, "market": "US", "cik": cik,
            "profitCol": profit_col, "marginCol": margin_col, "unit": s.get("unit"), "reports": reports}


PERIOD_END = {
    "NVDA": {"FY26 Q4": "2026-01-25", "FY27 Q1": "2026-04-26", "FY27 Q2": "2026-07-26", "FY27 Q3": "2026-10-25"},
    "INTC": {"2025 Q4": "2025-12-27", "2026 Q1": "2026-03-28", "2026 Q2": "2026-06-27", "2026 Q3": "2026-09-26"},
    "ORCL": {"FY26 Q3": "2026-02-28", "FY26 Q4": "2026-05-31", "FY27 Q1": "2026-08-31", "FY27 Q2": "2026-11-30"},
    "TSLA": {"2025 Q4": "2025-12-31", "2026 Q1": "2026-03-31", "2026 Q2": "2026-06-30", "2026 Q3": "2026-09-30"},
}
Q4_LABELS = {"NVDA": {"FY26 Q4"}, "INTC": {"2025 Q4"}, "ORCL": {"FY26 Q4"}, "TSLA": {"2025 Q4"}}
# 8-K 业绩公告（Item 2.02）accession，按季度对应；特斯拉季度初的 2.02 为产销数据公告，不计入
EARNINGS_8K = {
    "NVDA": {"FY26 Q4": "0001045810-26-000019", "FY27 Q1": "0001045810-26-000051", "FY27 Q2": "0001045810-26-000073", "FY27 Q3": "0001045810-26-000088"},
    "INTC": {"2025 Q4": "0000050863-26-000009", "2026 Q1": "0000050863-26-000077", "2026 Q2": "0000050863-26-000155", "2026 Q3": "0000050863-26-000188"},
    "ORCL": {"FY26 Q3": "0001193125-26-100148", "FY26 Q4": "0001193125-26-265848", "FY27 Q1": "0001193125-26-387905", "FY27 Q2": "0001193125-26-495937"},
    "TSLA": {"2025 Q4": "0001628280-26-003837", "2026 Q1": "0001628280-26-026551", "2026 Q2": "0001628280-26-049213", "2026 Q3": "0001628280-26-066738"},
}
ANNUAL = {
    "NVDA": {"form": "10-K", "acc": "0001045810-26-000021", "period": "FY26 全年", "end": "2026-01-25", "fy": "fiscal 2026"},
    "INTC": {"form": "10-K", "acc": "0000050863-26-000011", "period": "2025 全年", "end": "2025-12-27", "fy": "fiscal 2025"},
    "ORCL": {"form": "10-K", "acc": "0001193125-26-277521", "period": "FY26 全年", "end": "2026-05-31", "fy": "fiscal 2026"},
    "TSLA": {"form": "10-K", "acc": "0001628280-26-003952", "period": "2025 全年", "end": "2025-12-31", "fy": "fiscal 2025"},
}


def _is_q4(sym, label):
    """已知季度沿用 Q4_LABELS；未来新季度按标签以 “Q4” 结尾判断（NVDA/ORCL 的 FYxx Q4、INTC/TSLA 的 YYYY Q4）。"""
    if label in (Q4_LABELS.get(sym) or set()):
        return True
    if label in (PERIOD_END.get(sym) or {}):
        return False
    return str(label or "").strip().upper().endswith("Q4")


def _d(x):
    try:
        return date.fromisoformat(str(x)[:10])
    except Exception:
        return None


def earnings_8k(rows, sym, label, end=None):
    known = EARNINGS_8K.get(sym) or {}
    if label in known:
        acc = known.get(label)
        for r in rows:
            if r[3] == acc:
                return r
        return None
    # 未来新季度：在 SEC 公告快照中查找报告期之后最近的 8-K（Item 2.02 业绩公告）。
    # 特斯拉季末后数日内的 2.02 为产销数据公告，因此优先取报告期结束后 10–100 天内最早的一份。
    if end is None:
        return None
    ed = _d(end)
    if not ed:
        return None
    cands = []
    for r in rows or []:
        try:
            if r[0] != "8-K" or "2.02" not in (r[5] or ""):
                continue
            fd = _d(r[1])
        except Exception:
            continue
        if fd and ed < fd <= ed + timedelta(days=100):
            cands.append((fd, r))
    if not cands:
        return None
    later = [c for c in cands if (c[0] - ed).days >= 10]
    pool = later or cands
    pool.sort(key=lambda c: c[0])
    return pool[0][1]


def sec_browse_url(cik):
    return "https://www.sec.gov/edgar/browse/?CIK=%s" % cik


def exhibit_doc(cik, eightk, online):
    acc = eightk[3]
    # [FIX-B3] 已核实的 8-K accession 不可变，优先命中本地 EXHIBITS，避免每次 CI 重复打 16+ 次 SEC index.json
    if acc in EXHIBITS:
        return EXHIBITS[acc]
    doc = fetch_exhibit(cik, acc) if online else None
    return doc or eightk[4]


def items_en(items):
    names = {"2.02": "Results of Operations and Financial Condition", "7.01": "Regulation FD Disclosure",
             "8.01": "Other Events", "9.01": "Financial Statements and Exhibits", "2.05": "Costs Associated with Exit or Disposal Activities"}
    out = []
    for it in (items or "").split(","):
        it = it.strip()
        if it:
            out.append(("Item %s %s" % (it, names.get(it, ""))).strip())
    return out


def items_zh(items):
    names = {"2.02": "业绩与财务状况公告", "7.01": "公平披露（FD）", "8.01": "其他重大事件", "9.01": "财务报表与附件", "2.05": "退出或处置相关费用"}
    out = []
    for it in (items or "").split(","):
        it = it.strip()
        if it:
            out.append("%s %s" % (it, names.get(it, "")))
    return out


def q_metrics_table(s, q, xr, prev, end, q4_derived=False):
    profit_col = s.get("profitCol") or "净利润"
    margin_col = s.get("marginCol") or "毛利率"
    q4_tag = "（10-K 全年减前三季推算）" if q4_derived else ""
    rows = [fin_row("报告期", q["label"] + "（截至 " + end + "）", "Period", q["label"] + " (ended " + end + ")")]
    # 营收与同比直接优先取自 SEC 官方 XBRL
    if xr and xr[2] is not None:
        rows.append(fin_row("营收（SEC XBRL）" + q4_tag, usd_yi(xr[2]), "Revenue (SEC XBRL)", usd_b(xr[2])))
        yoy = pct(xr[2], prev[2]) if (prev and prev[2]) else None
        yoy_s = pct_s(yoy) if yoy is not None else money_zh(q.get("yoy") or "—")
        rows.append(fin_row("营收同比", yoy_s, "Revenue YoY", yoy_s))
    else:
        rows.append(fin_row("营收（Yahoo Finance）", fmt_yi(q["revenue"] * 10) + " 亿美元", "Revenue (Yahoo Finance)", "$%s billion" % (("%.3f" % q["revenue"]).rstrip("0").rstrip("."))))
        rows.append(fin_row("营收同比", money_zh(q.get("yoy") or "—"), "Revenue YoY", q.get("yoy") or "—"))
    # 净利润（SEC XBRL）
    if xr and xr[3] is not None:
        rows.append(fin_row("净利润（SEC XBRL）" + q4_tag, usd_yi(xr[3]), "Net income (SEC XBRL)", usd_b(xr[3])))
    elif q.get("profitLabel"):
        rows.append(fin_row(profit_col + "（Yahoo Finance）", money_zh(q["profitLabel"]) + "美元", "Net income", q.get("profitLabel")))
    # 稀释 EPS（SEC XBRL 优先）
    if xr and xr[4] is not None:
        eps_zh = ("−" if xr[4] < 0 else "") + "%.2f 美元" % abs(xr[4])
        eps_en = ("-$%.2f" % abs(xr[4])) if xr[4] < 0 else ("$%.2f" % xr[4])
        rows.append(fin_row("稀释每股收益（SEC XBRL）", eps_zh, "Diluted EPS (SEC XBRL)", eps_en))
    else:
        eps = q.get("eps") or "—"
        rows.append(fin_row("稀释每股收益（GAAP）", (money_zh(eps) + " 美元") if eps not in ("—", "") and not eps.startswith("净利") else eps, "Diluted EPS (GAAP)", "$" + eps if eps not in ("—", "") else "—"))
    if q.get("margin") is not None:
        rows.append(fin_row(margin_col + "（Yahoo Finance）", fmt_margin(q.get("margin")), "GAAP gross margin (Yahoo Finance)" if margin_col == "毛利率" else "Operating margin (Yahoo Finance)", fmt_margin(q.get("margin"))))
    if xr:
        if xr[5] is not None:
            rows.append(fin_row("经营现金流（SEC XBRL）", usd_yi(xr[5]) + ("（由累计值推算）" if (len(xr) > 9 and xr[9]) else ""), "Operating cash flow (SEC XBRL)", usd_b(xr[5]) + (" (derived from YTD)" if (len(xr) > 9 and xr[9]) else "")))
        if xr[6] is not None:
            rows.append(fin_row("现金及等价物（SEC XBRL，期末）", usd_yi(xr[6]), "Cash & equivalents (SEC XBRL, period end)", usd_b(xr[6])))
    if prev:
        rows.append(fin_row("上年同期营收（SEC XBRL）", usd_yi(prev[2]), "Revenue, prior-year quarter (SEC XBRL)", usd_b(prev[2])))
        rows.append(fin_row("上年同期净利润（SEC XBRL）", usd_yi(prev[3]), "Net income, prior-year quarter (SEC XBRL)", usd_b(prev[3])))
    return rows


def core_from_q(s, q, xr=None, prev=None):
    chips = []
    if xr and xr[2] is not None:
        yoy = pct(xr[2], prev[2]) if (prev and prev[2]) else None
        sub = ("同比 " + pct_s(yoy)) if yoy is not None else ("同比 " + (q.get("yoy") or "—"))
        chips.append(metric("营收", usd_yi(xr[2]), sub))
    else:
        rev = fmt_yi(q["revenue"] * 10)
        chips.append(metric("营收", rev + " 亿美元", "同比 " + (q.get("yoy") or "—")))
    if xr and xr[3] is not None:
        chips.append(metric("净利润", usd_yi(xr[3])))
    else:
        chips.append(metric(s.get("profitCol") or "净利润", money_zh(q.get("profitLabel") or "—") + "美元"))
    if xr and xr[4] is not None:
        chips.append(metric("稀释 EPS", ("−" if xr[4] < 0 else "") + "$%.2f" % abs(xr[4])))
    elif s.get("marginCol"):
        chips.append(metric(s["marginCol"], fmt_margin(q.get("margin"))))
    return chips


def quarter_card(sym, zh, en, cik, s, q, label, end, is_q4, tenq, eightk, xr, prev, q4_derived, online):
    txt = TEXT.get(sym, {}).get(label) or auto_quarter_text(en, label, end, xr, prev)
    summary_mode = "auto_xbrl" if txt.get("_auto") else "curated_zh"
    future_q = label not in (PERIOD_END.get(sym) or {})
    if is_q4:
        form = "10-K"
        if label in (Q4_LABELS.get(sym) or set()) and sym in ANNUAL:
            src = find_filing_by_acc(s, ANNUAL[sym]["acc"])
        else:
            src = tenq if (tenq and tenq[0] == "10-K") else None
        filing_date = src[1] if src else None
        doc_url = sec_url(cik, src[3], src[4]) if src else None
        acc = src[3] if src else None
        title_en = "%s Form 10-K for the fiscal year ended %s (includes fourth-quarter results)" % (en, end)
        form_badge_note = "第四季度业绩包含在年报 10-K 中（公司不单独提交第四季度 10-Q）；财务数字取自 SEC EDGAR 官方 XBRL。"
    else:
        form = "10-Q"
        filing_date = tenq[1] if tenq else None
        doc_url = sec_url(cik, tenq[3], tenq[4]) if tenq else None
        acc = tenq[3] if tenq else None
        title_en = "%s Form 10-Q for the quarterly period ended %s" % (en, end)
        form_badge_note = "财务数字取自 SEC EDGAR 官方 XBRL（data/sec_xbrl_core.json / data/sec_xbrl_shards/）。"
    rel_url = None
    if eightk:
        rel_url = sec_url(cik, eightk[3], exhibit_doc(cik, eightk, online))
    if future_q and not doc_url:
        # 未来新季度：10-Q/10-K 尚未提交或未匹配时，退回该季 8-K 业绩公告，再退回 SEC EDGAR 公司页面
        if eightk:
            doc_url = sec_url(cik, eightk[3], exhibit_doc(cik, eightk, online))
            filing_date = filing_date or eightk[1]
        else:
            doc_url = sec_browse_url(cik)
    detail = detail_zh(sym, s, q, txt, end, xr, prev, q4_derived)
    if form_badge_note:
        detail["note"] = form_badge_note
    key_en = list(txt["en"])
    if eightk:
        key_en.append("Earnings release furnished on Form 8-K (Item %s) filed %s, accession %s." % (eightk[5], eightk[1], eightk[3]))
    return {
        "id": "%s-%s-quarterly" % (sym, label.replace(" ", "")),
        "symbol": sym, "companyZh": zh, "companyEn": en,
        "category": "quarterly",
        "form": form,
        "formLabel": ("季报 · 全年 10-K" if is_q4 else "季报 10-Q"),
        "period": label,
        "filingDate": filing_date,
        "periodEnd": end,
        "summaryMode": summary_mode,
        "coreMetrics": core_from_q(s, q, xr, prev),
        "headlineZh": txt["headline"],
        "detailZh": detail,
        "originalEn": {
            "title": title_en,
            "form": form,
            "filingDate": filing_date,
            "periodEnd": end,
            "accessionNumber": acc,
            "cik": cik,
            "sourceLabel": "SEC EDGAR",
            "keyFactsEn": key_en,
            "originalUrl": doc_url,
            "earningsReleaseUrl": rel_url,
            "originalLanguage": "en",
        },
        "sortDate": filing_date or end or "",
    }


def find_filing_by_acc(s, acc):
    for r in s["secFilings"]["filings"]:
        if r[3] == acc:
            return r
    # 旧公告可能不在 stocks.json 的最近 12 条里，从 sec_filings.json 取
    rows = load("sec_filings.json")["ciks"][s["secFilings"]["cik"]]["f"]
    for r in rows:
        if r[3] == acc:
            return r
    return None


def release_card(sym, zh, en, cik, s, q, label, end, eightk, xr, prev, q4_derived, online):
    txt = TEXT.get(sym, {}).get(label) or auto_quarter_text(en, label, end, xr, prev)
    summary_mode = "auto_xbrl" if txt.get("_auto") else "curated_zh"
    doc = exhibit_doc(cik, eightk, online)
    url = sec_url(cik, eightk[3], doc)
    detail = detail_zh(sym, s, q, txt, end, xr, prev, q4_derived)
    detail["summary"] = "业绩快报（8-K 附件 99.1，%s 提交）：" % eightk[1] + detail["summary"]
    detail["note"] = "财务数字取自 SEC EDGAR 官方 XBRL（data/sec_xbrl_core.json / data/sec_xbrl_shards/）；原文见 8-K 附件 99.1。"
    key_en = list(txt["enRelease"])
    key_en.append("Form 8-K filed %s; " % eightk[1] + "; ".join(items_en(eightk[5])) + ".")
    key_en.append("8-K cover document: " + sec_url(cik, eightk[3], eightk[4]))
    return {
        "id": "%s-%s-release" % (sym, label.replace(" ", "")),
        "symbol": sym, "companyZh": zh, "companyEn": en,
        "category": "earnings_release",
        "form": "8-K",
        "formLabel": "业绩快报 8-K",
        "period": label,
        "filingDate": eightk[1],
        "periodEnd": end,
        "summaryMode": summary_mode,
        "coreMetrics": core_from_q(s, q, xr, prev),
        "headlineZh": txt["headline"],
        "detailZh": detail,
        "originalEn": {
            "title": txt["releaseTitle"],
            "form": "8-K",
            "items": eightk[5],
            "itemsZh": items_zh(eightk[5]),
            "filingDate": eightk[1],
            "periodEnd": eightk[2],
            "accessionNumber": eightk[3],
            "cik": cik,
            "exhibit": "EX-99.1",
            "sourceLabel": "SEC EDGAR（8-K 附件 99.1 业绩新闻稿）",
            "keyFactsEn": key_en,
            "originalUrl": url,
            "coverUrl": sec_url(cik, eightk[3], eightk[4]),
            "originalLanguage": "en",
        },
        "sortDate": eightk[1],
    }


def detail_zh(sym, s, q, txt, end, xr, prev, q4_derived=False):
    # 严禁混入 stocks.json 无来源静态点评，仅使用官方公告与 SEC XBRL 事实
    d = {
        "summary": txt["summary"],
        "highlights": txt["highlights"],
        "segments": txt.get("drivers", []),
        "segmentsTitle": "业务要点",
        "guidanceOrOutlook": txt.get("outlook", []),
        "risks": [],
    }
    d["financialTable"] = q_metrics_table(s, q, xr, prev, end, q4_derived)
    return d


def build_annual(sym, zh, en, cik, s, rows, x):
    a = ANNUAL.get(sym)
    # 优先检测 SEC 最新 10-K：若已出现比预置 ANNUAL 更新的年报，自动切换并以 SEC XBRL 客观数据生成结构化摘要（不编造观点）
    k10_rows = [r for r in rows if r and r[0] == "10-K"]
    k10_rows.sort(key=lambda r: r[1] or "", reverse=True)
    latest_10k = k10_rows[0] if k10_rows else None

    f = None
    use_curated = False
    if a:
        for r in rows:
            if r[3] == a["acc"]:
                f = r
                use_curated = True
                break
    if latest_10k and (not f or (latest_10k[2] or latest_10k[1] or "") > (a["end"] if a else "")):
        f = latest_10k
        use_curated = bool(a and f[3] == a["acc"])
    if not f:
        return None

    end_date = a["end"] if use_curated else (f[2] or f[1])
    fy_label = a["fy"] if use_curated else ("FY" + str(end_date)[:4])
    period_label = a["period"] if use_curated else (str(end_date)[:4] + " 财年（" + fy_label + "）")
    xr = xbrl_row(x, end_date, "a")
    prev = None
    for r in x.get("a", []):
        if r[0] < end_date and (prev is None or r[0] > prev[0]):
            prev = r
    t = ANNUAL_TEXT[sym] if use_curated and sym in ANNUAL_TEXT else None
    chips = []
    yoy = pct(xr[2], prev[2]) if xr and prev else None
    # [FIX-B3] 原先直接 xr[4] < 0 与 "$%.2f" % xr[4]，当 SEC XBRL 缺失稀释 EPS（None）时抛出 TypeError；
    # 改为统一空值安全格式化，并修正负数英文格式为 -$x.xx
    eps_val = xr[4] if (xr and len(xr) > 4) else None
    eps_zh = (("−" if eps_val < 0 else "") + "$%.2f" % abs(eps_val)) if eps_val is not None else "—"
    eps_en = (("-$%.2f" % abs(eps_val)) if eps_val < 0 else ("$%.2f" % eps_val)) if eps_val is not None else "—"
    if xr:
        chips.append(metric("全年营收", usd_yi(xr[2]), "同比 " + pct_s(yoy) if yoy is not None else None))
        chips.append(metric("净利润", usd_yi(xr[3])))
        chips.append(metric("稀释 EPS", eps_zh))
    table = [fin_row("财年", period_label + "（截至 " + end_date + "）", "Fiscal year", fy_label + " (ended " + end_date + ")")]
    if xr:
        table += [
            fin_row("营收", usd_yi(xr[2]), "Revenue", usd_b(xr[2])),
            fin_row("营收同比", pct_s(yoy), "Revenue YoY", pct_s(yoy)),
            fin_row("净利润", usd_yi(xr[3]), "Net income", usd_b(xr[3])),
            fin_row("稀释每股收益", eps_zh, "Diluted EPS", eps_en),
            fin_row("经营现金流", usd_yi(xr[5]), "Operating cash flow", usd_b(xr[5])),
            fin_row("现金及等价物（期末）", usd_yi(xr[6]), "Cash & equivalents (period end)", usd_b(xr[6])),
        ]
        if prev:
            table += [fin_row("上一财年营收", usd_yi(prev[2]), "Revenue, prior fiscal year", usd_b(prev[2])),
                      fin_row("上一财年净利润", usd_yi(prev[3]), "Net income, prior fiscal year", usd_b(prev[3]))]
    annual_fact_en = []
    if xr:
        eps_part = (", diluted EPS %s" % eps_en) if eps_val is not None else ""
        annual_fact_en.append("Annual figures from SEC XBRL company facts: revenue %s, net income %s%s." % (usd_b(xr[2]), usd_b(xr[3]), eps_part))
    if t:
        headline_zh = t["headline"]
        summary_zh = t["summary"]
        highlights_zh = t["highlights"]
        segments_zh = t.get("drivers", [])
        outlook_zh = t.get("outlook", [])
        key_facts_en = t["en"] + annual_fact_en
        summary_mode = "curated_zh"
    else:
        yoy_part = ("（同比 %s）" % pct_s(yoy)) if yoy is not None else ""
        headline_zh = ("%s %s 年报：营收 %s%s，净利润 %s" % (zh, fy_label, usd_yi(xr[2]), yoy_part, usd_yi(xr[3]))) if xr else ("%s %s Form 10-K 年报已提交" % (zh, fy_label))
        summary_zh = ("根据 SEC EDGAR 官方 10-K 及 XBRL 披露，%s 截至 %s 的 %s 全年营收 %s%s，净利润 %s，稀释每股收益 %s，经营现金流 %s。" % (
            zh, end_date, fy_label, usd_yi(xr[2]), yoy_part, usd_yi(xr[3]), eps_zh, usd_yi(xr[5])
        )) if xr else ("%s 已于 %s 向 SEC 提交 %s Form 10-K 年报，请点击下方原件查看完整财务报表。" % (zh, f[1], fy_label))
        highlights_zh = []
        if xr:
            highlights_zh.append("全年营收 %s%s。" % (usd_yi(xr[2]), yoy_part))
            highlights_zh.append("净利润 %s，稀释每股收益 %s。" % (usd_yi(xr[3]), eps_zh))
            highlights_zh.append("经营现金流 %s，期末现金及等价物 %s。" % (usd_yi(xr[5]), usd_yi(xr[6])))
        segments_zh = []
        outlook_zh = []
        key_facts_en = annual_fact_en or ["Form 10-K filed on %s for period ended %s." % (f[1], end_date)]
        summary_mode = "auto_sec_xbrl"
    return {
        "id": "%s-%s-annual" % (sym, period_label.replace(" ", "")),
        "symbol": sym, "companyZh": zh, "companyEn": en,
        "category": "annual",
        "form": "10-K",
        "formLabel": "年报 10-K",
        "period": period_label,
        "filingDate": f[1],
        "periodEnd": end_date,
        "summaryMode": summary_mode,
        "coreMetrics": chips,
        "headlineZh": headline_zh,
        "detailZh": {"summary": summary_zh, "highlights": highlights_zh, "segments": segments_zh,
                     "segmentsTitle": "业务要点", "guidanceOrOutlook": outlook_zh, "risks": [], "financialTable": table,
                     "note": "全年数字取自 SEC 官方 XBRL（data/sec_xbrl_core.json / data/sec_xbrl_shards/）。"},
        "originalEn": {
            "title": "%s Form 10-K for the fiscal year ended %s" % (en, end_date),
            "form": "10-K", "filingDate": f[1], "periodEnd": end_date, "accessionNumber": f[3], "cik": cik,
            "sourceLabel": "SEC EDGAR",
            "keyFactsEn": key_facts_en,
            "originalUrl": sec_url(cik, f[3], f[4]),
            "originalLanguage": "en",
        },
        "sortDate": f[1],
    }


SK_NEWSROOM = "https://news.skhynix.com/en/"
_SK_NEWSROOM_CACHE = {}


def fetch_sk_newsroom_posts(online=True):
    """轻量、带超时地读取 SK hynix Newsroom 英文首页与 RSS，返回 [(url, title)]；不可达时返回空列表。"""
    if not online:
        return []
    if "posts" in _SK_NEWSROOM_CACHE:
        return _SK_NEWSROOM_CACHE["posts"]
    posts = []
    if online:
        for url in (SK_NEWSROOM, "https://news.skhynix.com/en/feed/"):
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (StockResearchTerminal/1.0)"})
                with urllib.request.urlopen(req, timeout=10) as r:
                    html = r.read(3_000_000).decode("utf-8", "replace")
            except Exception as e:  # noqa
                print("[archive] SK hynix Newsroom fetch failed", url, e)
                continue
            for m in re.finditer(r'<item>.*?<title>(.*?)</title>.*?<link>(.*?)</link>.*?</item>', html, re.S):
                posts.append((m.group(2).strip(), re.sub(r"<!\[CDATA\[|\]\]>", "", m.group(1)).strip()))
            for m in re.finditer(r'href=["\'](https?://news\.skhynix\.com/en/[^"\'#?]+)["\'][^>]*>(.*?)</a>', html, re.S):
                posts.append((m.group(1).strip(), re.sub(r"<[^>]+>", " ", m.group(2)).strip()))
            for m in re.finditer(r'<link>(https?://news\.skhynix\.com/[^<]+)</link>\s*(?:<[^>]+>\s*)*?', html):
                posts.append((m.group(1).strip(), ""))
            for m in re.finditer(r'href=["\'](/en/[^"\'#?]+)["\']', html):
                posts.append(("https://news.skhynix.com" + m.group(1), ""))
    seen_idx, out = {}, []
    for u, t in posts:
        if u not in seen_idx:
            seen_idx[u] = len(out)
            out.append((u, t))
        elif t and not out[seen_idx[u]][1]:
            out[seen_idx[u]] = (u, t)
    _SK_NEWSROOM_CACHE["posts"] = out
    return out


def find_sk_release(label, online=True):
    """按季度标签（如 2026 Q4）在 Newsroom 列表中匹配官方业绩新闻稿，返回 (url, title) 或 (None, None)。"""
    m = re.match(r"^(\d{4})\s*Q([1-4])$", str(label or "").strip())
    if not m:
        return None, None
    year, qn = m.group(1), m.group(2)
    yy = year[2:]
    pats = [r"q%s[-_]?%s" % (qn, year), r"%s[-_]?q%s(?!\d)" % (year, qn), r"%sq%s(?!\d)" % (qn, yy),
            r"%sq[-_]?%s(?!\d)" % (yy, qn)]
    if qn == "4":
        pats += [r"fy%s(?!\d)" % yy, r"fy[-_]?%s" % year]
    for u, t in fetch_sk_newsroom_posts(online):
        hay = (u + " " + (t or "")).lower()
        if "result" not in hay:
            continue
        if any(re.search(p, hay) for p in pats):
            return u, (t or None)
    return None, None


def _krw_t(v, nd=2):
    if v is None:
        return "—"
    return ("−" if v < 0 else "") + ("%.*f" % (nd, abs(v))) + " 万亿韩元"


def _sk_net_income(q):
    if isinstance(q.get("netIncome"), (int, float)):
        return q["netIncome"]
    m = re.search(r"-?\d+(?:\.\d+)?", str(q.get("eps") or ""))
    return float(m.group(0)) if m and "净利" in str(q.get("eps") or "") else None


def auto_sk_quarter_text(q):
    """未来新季度的中英文摘要：只使用该季度 stocks.json 中的真实数字（营收、营业利润、净利润、营业利润率），不添加任何推断。"""
    label = q.get("label") or ""
    end = q.get("end") or ""
    rev = q.get("revenue") if isinstance(q.get("revenue"), (int, float)) else None
    op = q.get("profit") if isinstance(q.get("profit"), (int, float)) else None
    ni = _sk_net_income(q)
    om = q.get("margin") if isinstance(q.get("margin"), (int, float)) and q.get("margin") else (round(op / rev * 100, 1) if op is not None and rev else None)
    nm = round(ni / rev * 100, 1) if ni is not None and rev else None
    yoy = q.get("yoy") if q.get("yoy") not in (None, "", "—") else None
    src = q.get("source") or "Yahoo Finance (000660.KS)"
    rev_s, op_s, ni_s = _krw_t(rev), _krw_t(op), _krw_t(ni)
    om_s = "%.1f%%" % om if om is not None else "—"
    nm_s = "%.1f%%" % nm if nm is not None else "—"
    yoy_zh = ("，同比 %s" % str(yoy).replace("-", "−")) if yoy else ""
    yoy_en = (" (%s YoY)" % yoy) if yoy else ""
    headline = "%s 营收 %s%s；营业利润 %s，营业利润率 %s。" % (label, rev_s, yoy_zh, op_s, om_s)
    summary = ("SK 海力士 %s（报告期截至 %s）业绩数据，依据 %s 季度利润表自动整理：营收 %s%s，营业利润 %s（营业利润率 %s），净利润 %s（净利率 %s）。"
               "官方业绩新闻稿原文请见 SK hynix Newsroom。" % (label, end, src, rev_s, yoy_zh, op_s, om_s, ni_s, nm_s))
    highlights = ["营收 %s%s。" % (rev_s, yoy_zh), "营业利润 %s，营业利润率 %s。" % (op_s, om_s), "净利润 %s，净利率 %s。" % (ni_s, nm_s)]
    en = ["SK hynix %s results (period ended %s), compiled automatically from %s quarterly financials." % (label, end, src),
          "Revenue %s%s; operating profit %s (operating margin %s); net profit %s (net margin %s)." % (
              ("%.3f trillion won" % rev) if rev is not None else "—", yoy_en,
              ("%.3f trillion won" % op) if op is not None else "—", om_s,
              ("%.3f trillion won" % ni) if ni is not None else "—", nm_s),
          "Official earnings press release: SK hynix Newsroom (https://news.skhynix.com/en/)."]
    return {"headline": headline, "summary": summary, "highlights": highlights, "en": en,
            "revEn": ("%.4f trillion won" % rev) if rev is not None else "—",
            "opEn": ("%.4f trillion won" % op) if op is not None else "—",
            "npEn": ("%.4f trillion won" % ni) if ni is not None else "—",
            "_auto": True}


# ------------------------------------------------------------------ SK hynix
def build_sk(s, online=True):
    sym = "000660.KS"
    zh = s["name"]
    en = COMPANY_EN[sym]
    reports = []
    qs = s["quarters"]
    # 每份 SK hynix Newsroom 官方业绩新闻稿仅生成 1 张卡片，避免同一份新闻稿重复列出
    for q in qs:
        label = q["label"]
        curated = label in SK_TEXT and label in SK_URLS and label in SK_TITLES and label in SK_DATES
        if curated:
            t = SK_TEXT[label]
            src_url, src_title, filed = SK_URLS[label], SK_TITLES[label], SK_DATES[label]
        else:
            # 未来新季度（如 2026 Q4、2027 Q1）：不在人工整理表中，自动生成事实摘要，绝不抛 KeyError
            t = auto_sk_quarter_text(q)
            found_url, found_title = find_sk_release(label, online)
            src_url = found_url or SK_NEWSROOM
            src_title = (re.split(r"\s{2,}|\t", found_title.strip())[0].strip() if found_title else "") or ("SK hynix Newsroom（%s 官方业绩新闻稿）" % label)
            filed = q.get("reportDate") or None
        chips = [metric("营收", (("%.2f" % q["revenue"]) if isinstance(q.get("revenue"), (int, float)) else "—") + " 万亿韩元", "同比 " + str(q.get("yoy") or "—")),
                 metric("营业利润", str(q.get("profitLabel") or "—") + "韩元"),
                 metric("营业利润率", fmt_margin(q["margin"]))]
        # [FIX-B4] stocks.json 中 SK 海力士营收为 3 位小数，原先 %.4f 会硬补第 4 位 0（如 104.6160）与英文原稿 104.6155 冲突；改为按实际 3 位精度输出
        rev_krw_s = (("%.3f" % q["revenue"]).rstrip("0").rstrip(".")) if isinstance(q.get("revenue"), (int, float)) else "—"
        table = [fin_row("报告期", label + "（截至 " + str(q.get("end") or "—") + "）", "Period", label + " (ended " + str(q.get("end") or "—") + ")"),
                 fin_row("营收", rev_krw_s + (" 万亿韩元" if rev_krw_s != "—" else ""), "Revenue", t["revEn"]),
                 fin_row("营收同比", q.get("yoy") or "—", "Revenue YoY", q.get("yoy") or "—"),
                 fin_row("营业利润", str(q.get("profitLabel") or "—") + "韩元", "Operating profit", t["opEn"]),
                 fin_row("营业利润率", fmt_margin(q["margin"]), "Operating margin", fmt_margin(q["margin"])),
                 fin_row("净利润", (str(q.get("eps") or "—").replace("净利 ", "") + "韩元") if "净利" in str(q.get("eps") or "") else _krw_t(_sk_net_income(q)), "Net profit", t["npEn"])]
        detail = {
            "summary": t["summary"], "highlights": t["highlights"], "segments": t.get("drivers", []),
            "segmentsTitle": "业务要点", "guidanceOrOutlook": t.get("outlook", []), "risks": [],
            "financialTable": table,
            "note": ("数据与原文摘录来自 SK hynix Newsroom 官方英文新闻稿（发布日期 %s）。" % filed) if curated else
                    ("本季度摘要由 %s 的真实季度财务数据自动整理（Yahoo Finance / SK hynix IR），非官方新闻稿原文翻译；官方原文请见 SK hynix Newsroom。" % (q.get("source") or "Yahoo Finance (000660.KS)")),
        }
        card = {
            "id": "000660KS-%s-quarterly" % label.replace(" ", ""),
            "symbol": sym, "companyZh": zh, "companyEn": en,
            "category": "quarterly", "form": "季报新闻稿", "formLabel": "季报 · 官方业绩新闻稿" if curated else "季报 · 自动整理（Yahoo Finance / SK hynix IR）",
            "period": label, "filingDate": filed, "periodEnd": q.get("end"),
            "summaryMode": "curated_zh" if curated else "auto_financials",
            "sourceName": "SK hynix Newsroom" if curated else (q.get("source") or "Yahoo Finance (000660.KS)"),
            "sourceUrl": src_url,
            "coreMetrics": chips, "headlineZh": t["headline"], "detailZh": detail,
            "originalEn": {
                "title": src_title, "form": "Earnings press release",
                "filingDate": filed, "periodEnd": q.get("end"),
                "sourceLabel": "SK hynix Newsroom（公司官方英文新闻稿）",
                "keyFactsEn": t["en"], "originalUrl": src_url, "originalLanguage": "en",
            },
        }
        if not curated:
            card["summaryOrigin"] = "auto_financials"
        reports.append(card)
    # 年报 FY25（独立全年业绩卡片，附官方新闻稿原链与发布日期）
    t = SK_TEXT["FY25"]
    reports.append({
        "id": "000660KS-FY25-annual", "symbol": sym, "companyZh": zh, "companyEn": en,
        "category": "annual", "form": "年报新闻稿", "formLabel": "年报 · 全年业绩新闻稿",
        "period": "2025 全年", "filingDate": SK_DATES["FY25"], "periodEnd": "2025-12-31",
        "summaryMode": "curated_zh",
        "sourceName": "SK hynix Newsroom", "sourceUrl": SK_URLS["FY25"],
        "coreMetrics": [metric("全年营收", "97.15 万亿韩元", "同比 +47%"), metric("营业利润", "47.21 万亿韩元"), metric("营业利润率", "49%")],
        "headlineZh": t["headline"],
        "detailZh": {
            "summary": t["summary"], "highlights": t["highlights"], "segments": t.get("drivers", []),
            "segmentsTitle": "业务要点", "guidanceOrOutlook": t.get("outlook", []), "risks": [],
            "note": "全年业绩数字与原文摘录来自 SK hynix Newsroom 官方英文新闻稿（发布日期 %s）。" % SK_DATES["FY25"],
            "financialTable": [
                fin_row("报告期", "2025 全年（截至 2025-12-31）", "Period", "FY2025 (ended 2025-12-31)"),
                fin_row("营收", "97.1467 万亿韩元", "Revenue", "97.1467 trillion won"),
                fin_row("营收同比", "+47%（FY2024 为 66.1930 万亿韩元）", "Revenue YoY", "+47% (FY2024: 66.1930 trillion won)"),
                fin_row("营业利润", "47.2063 万亿韩元", "Operating profit", "47.2063 trillion won"),
                fin_row("营业利润率", "49%", "Operating margin", "49%"),
                fin_row("净利润", "42.9479 万亿韩元", "Net profit", "42.9479 trillion won"),
            ],
        },
        "originalEn": {
            "title": SK_TITLES["FY25"], "form": "Annual results press release",
            "filingDate": SK_DATES["FY25"], "periodEnd": "2025-12-31",
            "sourceLabel": "SK hynix Newsroom（公司官方英文新闻稿）",
            "keyFactsEn": t["en"], "originalUrl": SK_URLS["FY25"], "originalLanguage": "en",
        },
    })
    reports.sort(key=lambda r: (r["filingDate"] or r.get("periodEnd") or "", {"quarterly": 1, "annual": 2, "earnings_release": 0}[r["category"]]), reverse=True)
    return {"symbol": sym, "companyZh": zh, "companyEn": en, "market": "KR", "profitCol": "营业利润", "marginCol": "营业利润率", "unit": s.get("unit"), "reports": reports}


# ------------------------------------------------------------------ 中文翻译 / 英文原句（全部摘自 SEC 附件 99.1 或公司官方新闻稿，或 data/stocks.json）

TEXT = {
  "NVDA": {
    "FY26 Q4": {
      "headline": "FY26 Q4 营收 681 亿美元，同比 +73%；FY26 全年营收 2,159 亿美元，同比 +65%。",
      "summary": "英伟达公布截至 2026 年 1 月 25 日的 2026 财年第四季度业绩：单季营收 681 亿美元，环比 +20%、同比 +73%；全年营收 2,159 亿美元，同比 +65%。",
      "highlights": ["Q4 营收 681 亿美元，环比 +20%，同比 +73%。", "Q4 数据中心营收 623 亿美元，环比 +22%，同比 +75%。", "FY26 全年营收 2,159 亿美元，同比 +65%。", "Q4 GAAP 与非 GAAP 毛利率分别为 75.0% 和 75.2%；全年分别为 71.1% 和 71.3%。", "Q4 稀释每股收益 GAAP 1.76 美元、非 GAAP 1.62 美元；全年 GAAP 4.90 美元、非 GAAP 4.77 美元。"],
      "outlook": ["公司对 FY27 Q1 的营收指引为 780 亿美元（±2%），不假设来自中国的数据中心算力收入。", "FY27 Q1 GAAP 与非 GAAP 毛利率指引分别为 74.9% 和 75.0%（±50 个基点）。"],
      "en": ["Record quarterly revenue of $68.1 billion, up 20% from Q3 and up 73% from a year ago.", "Record quarterly Data Center revenue of $62.3 billion, up 22% from Q3 and up 75% from a year ago.", "Record full-year revenue of $215.9 billion, up 65%.", "For the quarter, GAAP and non-GAAP gross margins were 75.0% and 75.2%, respectively.", "For the quarter, GAAP and non-GAAP earnings per diluted share were $1.76 and $1.62, respectively.", "Outlook: revenue for Q1 fiscal 2027 is expected to be $78.0 billion, plus or minus 2%."],
      "enRelease": ["NVIDIA Announces Financial Results for Fourth Quarter and Fiscal 2026 (February 25, 2026).", "Record quarterly revenue of $68.1 billion, up 20% from Q3 and up 73% from a year ago.", "Record full-year revenue of $215.9 billion, up 65%.", "For fiscal 2026, GAAP and non-GAAP earnings per diluted share were $4.90 and $4.77, respectively."],
      "releaseTitle": "NVIDIA Announces Financial Results for Fourth Quarter and Fiscal 2026 (Exhibit 99.1)",
    },
    "FY27 Q1": {
      "headline": "FY27 Q1 营收 816 亿美元，同比 +85%；宣布追加 800 亿美元回购授权并将季度股息提高至每股 0.25 美元。",
      "summary": "英伟达公布截至 2026 年 4 月 26 日的 2027 财年第一季度业绩：营收 816 亿美元，环比 +20%、同比 +85%。",
      "highlights": ["Q1 营收 816 亿美元，同比 +85%。", "数据中心营收 752 亿美元，同比 +92%。", "GAAP 与非 GAAP 毛利率分别为 74.9% 和 75.0%。", "稀释每股收益 GAAP 2.39 美元、非 GAAP 1.87 美元。", "宣布追加 800 亿美元股票回购授权，季度现金股息由每股 0.01 美元提高至 0.25 美元。"],
      "outlook": ["公司对 FY27 Q2 的营收指引为 910 亿美元（±2%），不假设来自中国的数据中心算力收入。", "FY27 Q2 GAAP 与非 GAAP 毛利率指引分别为 74.9% 和 75.0%（±50 个基点）。"],
      "en": ["Record revenue of $81.6 billion, up 85% from a year ago.", "Record Data Center revenue of $75.2 billion, up 92% from a year ago.", "NVIDIA announces $80.0 billion additional share repurchase authorization and increases its quarterly cash dividend from $0.01 per share to $0.25 per share.", "For the quarter, GAAP and non-GAAP gross margins were 74.9% and 75.0%, respectively.", "For the quarter, GAAP and non-GAAP earnings per diluted share were $2.39 and $1.87, respectively.", "Outlook: revenue for Q2 fiscal 2027 is expected to be $91.0 billion, plus or minus 2%."],
      "enRelease": ["NVIDIA Announces Financial Results for First Quarter Fiscal 2027 (May 20, 2026).", "Record revenue of $81.6 billion, up 85% from a year ago.", "Record Data Center revenue of $75.2 billion, up 92% from a year ago.", "NVIDIA announces $80.0 billion additional share repurchase authorization and increases its quarterly cash dividend from $0.01 per share to $0.25 per share."],
      "releaseTitle": "NVIDIA Announces Financial Results for First Quarter Fiscal 2027 (Exhibit 99.1)",
    },
    "FY27 Q2": {
      "headline": "FY27 Q2 营收 962 亿美元，同比 +106%；数据中心营收 890 亿美元，同比 +117%。",
      "summary": "英伟达公布截至 2026 年 7 月 26 日的 2027 财年第二季度业绩：营收 962 亿美元，环比 +18%、同比 +106%。",
      "highlights": ["Q2 营收 962 亿美元，同比 +106%。", "数据中心营收 890 亿美元，同比 +117%。", "GAAP 与非 GAAP 毛利率均为 75.0%。", "稀释每股收益 GAAP 2.46 美元、非 GAAP 2.22 美元。", "本季以回购和股息向股东返还约 260 亿美元；季末剩余回购授权约 990 亿美元。"],
      "outlook": ["公司对 FY27 Q3 的营收指引为 1,080 亿美元（±2%），不假设来自中国的数据中心算力收入。", "FY27 Q3 GAAP 与非 GAAP 毛利率指引均为 74.0%（±50 个基点）。"],
      "en": ["Revenue of $96.2 billion, up 106% from a year ago.", "Data Center revenue of $89.0 billion, up 117% from a year ago.", "GAAP and non-GAAP gross margins were both 75.0%.", "GAAP and non-GAAP earnings per diluted share were $2.46 and $2.22, respectively.", "During the second quarter of fiscal 2027, NVIDIA returned approximately $26.0 billion to shareholders.", "Outlook: revenue for Q3 fiscal 2027 is expected to be $108.0 billion, plus or minus 2%."],
      "enRelease": ["NVIDIA Announces Financial Results for Second Quarter Fiscal 2027 (August 26, 2026).", "Revenue of $96.2 billion, up 106% from a year ago.", "Data Center revenue of $89.0 billion, up 117% from a year ago.", "Outlook: revenue for Q3 fiscal 2027 is expected to be $108.0 billion, plus or minus 2%."],
      "releaseTitle": "NVIDIA Announces Financial Results for Second Quarter Fiscal 2027 (Exhibit 99.1)",
    },
    "FY27 Q3": {
      "headline": "FY27 Q3 营收 1,158 亿美元，同比 +103%；数据中心营收 1,076 亿美元，同比 +110%；Vera Rubin NVL72 已出货。",
      "summary": "英伟达公布截至 2026 年 10 月 25 日的 2027 财年第三季度业绩：营收 1,158 亿美元，环比 +20%、同比 +103%。",
      "highlights": ["营收 1,158 亿美元，同比 +103%。", "数据中心营收 1,076 亿美元，同比 +110%。", "GAAP 与非 GAAP 毛利率分别为 74.8% 和 74.9%。", "稀释每股收益 GAAP 2.70 美元、非 GAAP 2.68 美元。"],
      "outlook": ["FY27 Q4 营收指引约 1,300 亿美元（±3%）。"],
      "en": ["Revenue of $115.8 billion, up 103% from a year ago.", "Data Center revenue of $107.6 billion, up 110% from a year ago.", "Vera Rubin NVL72, the most versatile and advanced computing platform ever built, has shipped.", "GAAP and non-GAAP earnings per diluted share were $2.70 and $2.68, respectively.", "In September 2026, NVIDIA's Board of Directors approved an increase of $150 billion to the company's share repurchase authorization.", "Outlook: revenue for Q4 fiscal 2027 is expected to be $130.0 billion, plus or minus 3%."],
      "enRelease": ["NVIDIA Announces Financial Results for Third Quarter Fiscal 2027 (November 17, 2026).", "Revenue of $115.8 billion, up 103% from a year ago.", "Data Center revenue of $107.6 billion, up 110% from a year ago.", "During the third quarter of fiscal 2027, NVIDIA returned $28.1 billion to shareholders in the form of shares repurchased and cash dividends."],
      "releaseTitle": "NVIDIA Announces Financial Results for Third Quarter Fiscal 2027 (Exhibit 99.1)",
    },
  },
  "INTC": {
    "2025 Q4": {
      "headline": "2025 Q4 营收 137 亿美元，同比 −4%；全年营收 529 亿美元，同比持平。",
      "summary": "英特尔公布 2025 年第四季度及全年业绩：Q4 营收 137 亿美元，同比 −4%；全年营收 529 亿美元，同比持平（同比未就 2025 年第三季度 Altera 不再并表进行调整）。",
      "highlights": ["Q4 营收 137 亿美元，同比 −4%；全年营收 529 亿美元，同比持平。", "Q4 归属于英特尔的每股收益 −0.12 美元，非 GAAP 0.15 美元。", "全年归属于英特尔的每股收益 −0.06 美元，非 GAAP 0.42 美元。"],
      "outlook": ["公司预计 2026 年第一季度营收 117 亿至 127 亿美元；每股收益 −0.21 美元，非 GAAP 0.00 美元。", "Q1 2026 毛利率指引：GAAP 32.3%，非 GAAP 34.5%。"],
      "en": ["Fourth-quarter revenue was $13.7 billion, down 4% year-over-year (YoY). Full-year revenue was $52.9 billion, flat YoY.", "Fourth-quarter earnings (loss) per share (EPS) attributable to Intel was $(0.12); non-GAAP EPS attributable to Intel was $0.15.", "Full-year EPS attributable to Intel was $(0.06); non-GAAP EPS attributable to Intel was $0.42.", "Forecasting first-quarter 2026 revenue of $11.7 billion to $12.7 billion."],
      "enRelease": ["Intel Reports Fourth-Quarter and Full-Year 2025 Financial Results (January 22, 2026).", "Fourth-quarter revenue was $13.7 billion, down 4% year-over-year (YoY). Full-year revenue was $52.9 billion, flat YoY.", "Forecasting first-quarter 2026 revenue of $11.7 billion to $12.7 billion; expecting first-quarter EPS attributable to Intel of $(0.21) and non-GAAP EPS attributable to Intel of $0.00."],
      "releaseTitle": "Intel Reports Fourth-Quarter and Full-Year 2025 Financial Results (Exhibit 99.1)",
    },
    "2026 Q1": {
      "headline": "2026 Q1 营收 136 亿美元，同比 +7%；GAAP 每股亏损 0.73 美元，非 GAAP 每股收益 0.29 美元。",
      "summary": "英特尔公布 2026 年第一季度业绩：营收 136 亿美元，同比 +7%。",
      "highlights": ["Q1 营收 136 亿美元，同比 +7%。", "归属于英特尔的每股收益 −0.73 美元，非 GAAP 0.29 美元。"],
      "outlook": ["公司预计 2026 年第二季度营收 138 亿至 148 亿美元；每股收益 0.08 美元，非 GAAP 0.20 美元。", "Q2 2026 毛利率指引：GAAP 37.5%，非 GAAP 39.0%。"],
      "en": ["First-quarter revenue was $13.6 billion, up 7% year-over-year (YoY).", "First-quarter earnings (loss) per share (EPS) attributable to Intel was $(0.73); non-GAAP EPS attributable to Intel was $0.29.", "Forecasting second-quarter 2026 revenue of $13.8 billion to $14.8 billion."],
      "enRelease": ["Intel Reports First-Quarter 2026 Financial Results (April 23, 2026).", "First-quarter revenue was $13.6 billion, up 7% year-over-year (YoY).", "Forecasting second-quarter 2026 revenue of $13.8 billion to $14.8 billion; expecting second-quarter EPS attributable to Intel of $0.08 and non-GAAP EPS attributable to Intel of $0.20."],
      "releaseTitle": "Intel Reports First-Quarter 2026 Financial Results (Exhibit 99.1)",
    },
    "2026 Q2": {
      "headline": "2026 Q2 营收 161 亿美元，同比 +25%；GAAP 每股亏损 2.16 美元，非 GAAP 每股收益 0.42 美元。",
      "summary": "英特尔公布 2026 年第二季度业绩：营收 161 亿美元，同比 +25%。",
      "highlights": ["Q2 营收 161 亿美元，同比 +25%。", "归属于英特尔的每股收益 −2.16 美元，非 GAAP 0.42 美元。"],
      "outlook": ["公司预计 2026 年第三季度营收 158 亿至 168 亿美元；每股收益 0.31 美元，非 GAAP 0.38 美元。", "Q3 2026 毛利率指引：GAAP 41.0%，非 GAAP 42.0%。"],
      "en": ["Second-quarter revenue was $16.1 billion, up 25% year-over-year (YoY).", "Second-quarter earnings (loss) per share (EPS) attributable to Intel was $(2.16); non-GAAP EPS attributable to Intel was $0.42.", "Forecasting third-quarter 2026 revenue of $15.8 billion to $16.8 billion."],
      "enRelease": ["Intel Reports Second-Quarter 2026 Financial Results (July 23, 2026).", "Second-quarter revenue was $16.1 billion, up 25% year-over-year (YoY).", "Forecasting third-quarter 2026 revenue of $15.8 billion to $16.8 billion; expecting third-quarter EPS attributable to Intel of $0.31 and non-GAAP EPS attributable to Intel of $0.38."],
      "releaseTitle": "Intel Reports Second-Quarter 2026 Financial Results (Exhibit 99.1)",
    },
    "2026 Q3": {
      "headline": "2026 Q3 营收 165 亿美元，同比 +21%；GAAP 每股收益 0.60 美元，重回盈利。",
      "summary": "英特尔公布 2026 年第三季度业绩：营收 165 亿美元，同比 +21%。",
      "highlights": ["Q3 营收 165 亿美元，同比 +21%。", "归属于英特尔的每股收益 0.60 美元，非 GAAP 0.52 美元。"],
      "outlook": ["Q4 营收指引 150 亿至 160 亿美元。"],
      "en": ["Third-quarter revenue was $16.5 billion, up 21% year-over-year (YoY).", "Third-quarter earnings per share (EPS) attributable to Intel was $0.60; non-GAAP EPS attributable to Intel was $0.52.", "Forecasting fourth-quarter 2026 revenue of $15.0 billion to $16.0 billion; forecasting fourth-quarter EPS attributable to Intel of $0.10 and non-GAAP EPS attributable to Intel of $0.25."],
      "enRelease": ["Intel Reports Third-Quarter 2026 Financial Results (October 29, 2026).", "Third-quarter revenue was $16.5 billion, up 21% year-over-year (YoY).", "Forecasting fourth-quarter 2026 revenue of $15.0 billion to $16.0 billion."],
      "releaseTitle": "Intel Reports Third-Quarter 2026 Financial Results (Exhibit 99.1)",
    },
  },
  "ORCL": {
    "FY26 Q3": {
      "headline": "FY26 Q3 营收 172 亿美元，同比 +22%；RPO 5,530 亿美元，同比 +325%。",
      "summary": "甲骨文公布 2026 财年第三季度业绩：总营收 172 亿美元，美元口径同比 +22%、固定汇率同比 +18%。",
      "highlights": ["Q3 总营收 172 亿美元，同比 +22%（美元）。", "云营收（IaaS + SaaS）89 亿美元，同比 +44%。", "云基础设施（IaaS）营收 49 亿美元，同比 +84%。", "GAAP 每股收益 1.27 美元，同比 +24%；非 GAAP 1.79 美元，同比 +21%。", "剩余履约义务（RPO）5,530 亿美元，同比 +325%。"],
      "outlook": ["公司对 FY26 Q4 的指引：总营收美元口径同比 +19% 至 +21%，云营收美元口径同比 +46% 至 +50%。"],
      "en": ["Q3 Total Revenue $17.2 billion, up 22% in USD and up 18% in constant currency.", "Q3 Cloud Revenue (IaaS plus SaaS) $8.9 billion, up 44% in USD and up 41% in constant currency.", "Q3 Cloud Infrastructure Revenue (IaaS) $4.9 billion, up 84% in USD and up 81% in constant currency.", "Q3 GAAP Earnings per Share up 24% to $1.27, Non-GAAP Earnings per Share up 21% to $1.79.", "Q3 Remaining Performance Obligations $553 billion, up 325% year-over-year in USD."],
      "enRelease": ["Oracle Announces Fiscal 2026 Third Quarter Financial Results (March 10, 2026).", "Q3 Total Revenue $17.2 billion, up 22% in USD and up 18% in constant currency.", "Q3 Remaining Performance Obligations $553 billion, up 325% year-over-year in USD."],
      "releaseTitle": "Oracle Announces Fiscal 2026 Third Quarter Financial Results (Exhibit 99.1)",
    },
    "FY26 Q4": {
      "headline": "FY26 Q4 营收 192 亿美元，同比 +21%；FY26 全年营收 674 亿美元，同比 +17%；RPO 增至 6,380 亿美元。",
      "summary": "甲骨文公布 2026 财年第四季度及全年业绩：Q4 总营收 192 亿美元，美元口径同比 +21%；FY26 全年营收 674 亿美元，同比 +17%。",
      "highlights": ["Q4 总营收 192 亿美元，同比 +21%（美元）。", "Q4 云营收 99 亿美元，同比 +47%；其中云基础设施 58 亿美元，同比 +93%。", "Q4 GAAP 每股收益 1.45 美元，同比 +21%；非 GAAP 2.11 美元。", "FY26 全年营收 674 亿美元，同比 +17%；全年 GAAP 每股收益 5.83 美元，同比 +34%。", "RPO 本季增加 850 亿美元，由 5,530 亿美元增至 6,380 亿美元。"],
      "outlook": ["公司对 FY27 Q1 的指引：总营收同比 +27% 至 +29%，云营收美元口径同比 +58% 至 +64%。"],
      "en": ["Record Q4 Total Revenues $19.2 billion, up 21% USD, and up 20% constant currency.", "Record Q4 Total Cloud Revenues $9.9 billion, up 47% USD.", "Record Q4 Earnings per Share GAAP up 21% USD to $1.45, non-GAAP up 24% USD to $2.11.", "Record FY 2026 Total Revenues $67.4 billion, up 17% USD, and up 16% constant currency.", "Record Remaining Performance Obligations grew $85 billion in Q4 from $553 billion to $638 billion."],
      "enRelease": ["Oracle Announces Fiscal 2026 Fourth Quarter and Fiscal Full Year Financial Results (June 10, 2026).", "Record Q4 Total Revenues $19.2 billion, up 21% USD.", "Record FY 2026 Total Revenues $67.4 billion, up 17% USD."],
      "releaseTitle": "Oracle Announces Fiscal Q4 and Full Year 2026 Financial Results (Exhibit 99.1)",
    },
    "FY27 Q1": {
      "headline": "FY27 Q1 营收 193 亿美元，同比 +30%；云营收 116 亿美元，同比 +62%；RPO 6,640 亿美元。",
      "summary": "甲骨文公布 2027 财年第一季度业绩：总营收同比增长 30% 至 193 亿美元，本季交付了 850MW 新增数据中心容量。",
      "highlights": ["Q1 总营收 193 亿美元，同比 +30%。", "云营收 116 亿美元，同比 +62%；云基础设施营收 74 亿美元，同比 +121%。", "GAAP 每股收益 1.56 美元，同比 +55%；非 GAAP 1.92 美元，同比 +30%。", "RPO 同比增加 2,090 亿美元至 6,640 亿美元。"],
      "outlook": ["公司对 FY27 Q2 的指引：总营收同比 +30% 至 +34%。"],
      "en": ["Record Q1 Total Revenues up 30% in USD and constant currency to $19.3 billion.", "Record Q1 Total Cloud Revenues up 62% in USD & up 61% in constant currency to $11.6 billion.", "Q1 GAAP Earnings per Share up 55% in USD and up 54% in constant currency to $1.56, non-GAAP Earnings per Share up 30% in USD and constant currency to $1.92.", "Remaining Performance Obligations or RPO up $209 billion year-over-year to $664 billion."],
      "enRelease": ["Oracle Announces Fiscal 2027 First Quarter Financial Results (September 10, 2026).", "Record Q1 Total Revenues up 30% in USD and constant currency to $19.3 billion.", "Remaining Performance Obligations or RPO up $209 billion year-over-year to $664 billion."],
      "releaseTitle": "Oracle Announces Fiscal 2027 First Quarter Financial Results (Exhibit 99.1)",
    },
    "FY27 Q2": {
      "headline": "FY27 Q2 营收 221 亿美元，同比 +38%，超出营收指引近 10 亿美元；云营收同比 +80%。",
      "summary": "甲骨文公布 2027 财年第二季度业绩：总营收 221 亿美元，同比 +38%，超出营收指引近 10 亿美元。",
      "highlights": ["Q2 总营收 221 亿美元，同比 +38%。", "云营收 143 亿美元，同比 +80%。"],
      "outlook": ["FY27 Q3 营收指引同比 +36%–40%（美元口径）。"],
      "en": ["Oracle announces Strong Q2 Results, beating revenue guidance by nearly $1 billion.", "Q2 Total Revenues up 38% in USD and constant currency to $22.1 billion.", "Q2 Total Cloud Revenues up 80% in USD and constant currency to $14.3 billion.", "Q2 Cloud Infra (IaaS) Revenue up 146% in USD and constant currency to $10.0 billion.", "Q2 GAAP earnings per share of $1.58 and Q2 Non-GAAP earnings per share of $2.04.", "Remaining Performance Obligations or RPO up $115 billion year-over-year to $638 billion."],
      "enRelease": ["Oracle Announces Fiscal 2027 Second Quarter Financial Results (December 14, 2026).", "Q2 Total Revenues up 38% in USD and constant currency to $22.1 billion.", "New Cloud Infrastructure contracts totaling $42 billion signed."],
      "releaseTitle": "Oracle Announces Fiscal 2027 Second Quarter Financial Results (Exhibit 99.1)",
    },
  },
  "TSLA": {
    "2025 Q4": {
      "headline": "2025 Q4 营收 249 亿美元，同比 −3%；GAAP 毛利率 20.1%；2025 全年营收 948 亿美元。",
      "summary": "特斯拉发布 2025 年第四季度及全年股东信：Q4 总营收 249.01 亿美元，同比 −3%；GAAP 净利润 8.40 亿美元。",
      "highlights": ["Q4 总营收 249.01 亿美元，同比 −3%。", "Q4 汽车营收 176.93 亿美元，同比 −11%；储能营收 38.37 亿美元，同比 +25%。", "Q4 GAAP 毛利率 20.1%，同比提升 386 个基点。", "Q4 GAAP 净利润 8.40 亿美元，同比 −61%；稀释每股收益 GAAP 0.24 美元。", "2025 年储能部署量创 Q4 与全年新高。"],
      "outlook": ["公司表示将专注于工厂产能的最大化利用；交付与部署量将受产品总需求、供应链准备情况以及销售与自营车队之间分配决策的影响。", "公司表示将保持强劲资产负债表，维持足够流动性以支持产品路线图与长期产能扩张。"],
      "en": ["2025 marked a critical year for Tesla as we further expanded our mission and continued our transition from a hardware-centric business to a physical AI company.", "Total revenues Q4-2025 24,901 (USD millions), YoY -3%.", "Total GAAP gross margin Q4-2025 20.1%.", "Net income attributable to common stockholders (GAAP) Q4-2025 840 (USD millions), YoY -61%."],
      "enRelease": ["Tesla Q4 and FY 2025 Update (Exhibit 99.1 to Form 8-K, January 28, 2026).", "Total revenues Q4-2025 24,901 (USD millions), YoY -3%.", "2025 GAAP net income $3.8B; Q4 $0.8B."],
      "releaseTitle": "Tesla Q4 and FY 2025 Update (Exhibit 99.1)",
    },
    "2026 Q1": {
      "headline": "2026 Q1 营收 224 亿美元，同比 +16%；GAAP 毛利率 21.1%；GAAP 净利润 4.77 亿美元。",
      "summary": "特斯拉发布 2026 年第一季度股东信：总营收 223.87 亿美元，同比 +16%；GAAP 净利润 4.77 亿美元。",
      "highlights": ["Q1 总营收 223.87 亿美元，同比 +16%。", "汽车营收 162.34 亿美元，同比 +16%；服务及其他营收 37.45 亿美元，同比 +42%。", "GAAP 毛利率 21.1%，同比提升 478 个基点。", "GAAP 净利润 4.77 亿美元，同比 +17%；稀释每股收益 0.13 美元。"],
      "outlook": ["公司表示将专注于工厂产能的最大化利用。", "公司表示将保持强劲资产负债表，维持足够流动性以支持产品路线图与长期产能扩张。"],
      "en": ["Total revenues Q1-2026 22,387 (USD millions), YoY 16%.", "Total GAAP gross margin Q1-2026 21.1%.", "Net income attributable to common stockholders (GAAP) Q1-2026 477 (USD millions), YoY 17%.", "EPS attributable to common stockholders, diluted (GAAP) Q1-2026 0.13."],
      "enRelease": ["Tesla Q1 2026 Update (Exhibit 99.1 to Form 8-K, April 22, 2026).", "Total revenues Q1-2026 22,387 (USD millions), YoY 16%.", "Profitability: $0.9B GAAP operating income, $0.5B GAAP net income, $1.5B non-GAAP net income."],
      "releaseTitle": "Tesla Q1 2026 Update (Exhibit 99.1)",
    },
    "2026 Q2": {
      "headline": "2026 Q2 营收 282 亿美元，同比 +26%；过去十二个月营收首次超过 1,000 亿美元。",
      "summary": "特斯拉发布 2026 年第二季度股东信：总营收 282.36 亿美元，同比 +26%；GAAP 净利润 11.14 亿美元。",
      "highlights": ["Q2 总营收 282.36 亿美元，同比 +26%。", "过去十二个月营收首次超过 1,000 亿美元。", "汽车营收 205.16 亿美元，同比 +23%；服务及其他营收 45.81 亿美元，同比 +50%。", "GAAP 毛利率 16.8%；GAAP 净利润 11.14 亿美元，稀释每股收益 0.32 美元。", "实现第二季度交付量新高，Cybercab 开始生产。"],
      "outlook": ["公司表示将专注于工厂产能的最大化利用。", "公司表示将保持强劲资产负债表，维持足够流动性以支持产品路线图与长期产能扩张。"],
      "en": ["Tesla generated over $100B in revenue on a trailing twelve-month basis for the first time.", "Total revenues Q2-2026 28,236 (USD millions), YoY 26%.", "Total GAAP gross margin Q2-2026 16.8%.", "Net income attributable to common stockholders (GAAP) Q2-2026 1,114 (USD millions), YoY -5%."],
      "enRelease": ["Tesla Q2 2026 Update (Exhibit 99.1 to Form 8-K, July 22, 2026).", "Total revenues Q2-2026 28,236 (USD millions), YoY 26%.", "Record Q2 vehicle deliveries; Began production of Cybercab."],
      "releaseTitle": "Tesla Q2 2026 Update (Exhibit 99.1)",
    },
    "2026 Q3": {
      "headline": "2026 Q3 营收 280 亿美元，同比基本持平；GAAP 净利润 7.87 亿美元；Cybercab 加入奥斯汀 Robotaxi 车队。",
      "summary": "特斯拉发布 2026 年第三季度股东信：总营收 280.46 亿美元，同比基本持平；GAAP 净利润 7.87 亿美元。",
      "highlights": ["Q3 总营收 280.46 亿美元。", "连续第二个季度过去十二个月营收超过 1,000 亿美元。", "生产和交付了第 1,000 万辆汽车；Cybercab 在奥斯汀加入 Robotaxi 车队。"],
      "outlook": ["公司表示将专注于工厂产能的最大化利用。"],
      "en": ["We achieved our second consecutive quarter of TTM revenue in excess of $100B.", "Total revenues Q3-2026 28,046 (USD millions).", "Net income attributable to common stockholders (GAAP) Q3-2026 787 (USD millions).", "Produced and delivered our 10 millionth vehicle; Launched Cybercab into the Robotaxi fleet in Austin."],
      "enRelease": ["Tesla Q3 2026 Update (Exhibit 99.1 to Form 8-K, October 21, 2026).", "Profitability: $0.7B GAAP operating income, $0.8B GAAP net income, $1.7B non-GAAP net income.", "Total revenues Q3-2026 28,046 (USD millions)."],
      "releaseTitle": "Tesla Q3 2026 Update (Exhibit 99.1)",
    },
  },
}

ANNUAL_TEXT = {
  "NVDA": {"headline": "FY26 全年营收 2,159 亿美元，同比 +65%；GAAP 稀释每股收益 4.90 美元。",
           "summary": "英伟达 2026 财年（截至 2026 年 1 月 25 日）年报 10-K：全年营收 2,159 亿美元，同比 +65%；全年净利润约 1,201 亿美元。",
           "highlights": ["FY26 全年营收 2,159 亿美元，同比 +65%。", "FY26 全年 GAAP 与非 GAAP 毛利率分别为 71.1% 和 71.3%。", "FY26 全年 GAAP 与非 GAAP 稀释每股收益分别为 4.90 美元和 4.77 美元。"],
           "en": ["NVIDIA Form 10-K for the fiscal year ended January 25, 2026.", "Record full-year revenue of $215.9 billion, up 65% (Q4 and fiscal 2026 earnings release).", "For fiscal 2026, GAAP and non-GAAP gross margins were 71.1% and 71.3%, respectively."]},
  "INTC": {"headline": "2025 全年营收 529 亿美元，同比持平；全年 GAAP 每股亏损 0.06 美元。",
           "summary": "英特尔 2025 财年（截至 2025 年 12 月 27 日）年报 10-K：全年营收 529 亿美元，同比持平。",
           "highlights": ["2025 全年营收 529 亿美元，同比持平。", "全年归属于英特尔的每股收益 −0.06 美元，非 GAAP 0.42 美元。"],
           "en": ["Intel Form 10-K for the fiscal year ended December 27, 2025.", "Full-year revenue was $52.9 billion, flat YoY.", "Full-year EPS attributable to Intel was $(0.06); non-GAAP EPS attributable to Intel was $0.42."]},
  "ORCL": {"headline": "FY26 全年营收 674 亿美元，同比 +17%；GAAP 每股收益 5.83 美元，同比 +34%。",
           "summary": "甲骨文 2026 财年（截至 2026 年 5 月 31 日）年报 10-K：全年营收 674 亿美元，同比 +17%。",
           "highlights": ["FY26 全年营收 674 亿美元，同比 +17%（美元）。", "FY26 全年云营收 340 亿美元，同比 +39%。", "FY26 全年 GAAP 每股收益 5.83 美元，同比 +34%；非 GAAP 7.63 美元。"],
           "en": ["Oracle Form 10-K for the fiscal year ended May 31, 2026.", "Record FY 2026 Total Revenues $67.4 billion, up 17% USD, and up 16% constant currency.", "Record FY 2026 Earnings per Share GAAP up 34% USD to $5.83, non-GAAP up 27% USD to $7.63."]},
  "TSLA": {"headline": "2025 全年营收 948 亿美元；GAAP 净利润 37.9 亿美元，稀释每股收益 1.08 美元。",
           "summary": "特斯拉 2025 财年（截至 2025 年 12 月 31 日）年报 10-K：全年营收约 948 亿美元，净利润约 37.9 亿美元。",
           "highlights": ["2025 全年营收约 948 亿美元（SEC XBRL）。", "2025 全年 GAAP 净利润 38 亿美元（股东信口径 3.8B）。", "2025 年储能部署量 46.7 GWh。"],
           "en": ["Tesla Form 10-K for the fiscal year ended December 31, 2025.", "2025 marked a critical year for Tesla as we further expanded our mission and continued our transition from a hardware-centric business to a physical AI company."]},
}

SK_TEXT = {
  "2025 Q4": {"headline": "2025 Q4 营收 32.83 万亿韩元，同比 +66%；营业利润 19.17 万亿韩元，营业利润率 58%。",
              "summary": "SK 海力士公布 2025 年第四季度及全年业绩：Q4 营收环比 +34% 至 32.8267 万亿韩元，营业利润环比 +68% 至 19.1696 万亿韩元，营业利润率 58%，三项指标均创单季新高。",
              "highlights": ["Q4 营收 32.8267 万亿韩元，环比 +34%。", "Q4 营业利润 19.1696 万亿韩元，环比 +68%；营业利润率 58%。", "服务器对 HBM 及通用存储的需求大幅增加。"],
              "revEn": "32.8267 trillion won", "opEn": "19.1696 trillion won", "npEn": "15.2460 trillion won",
              "en": ["SK hynix Announces FY25 Financial Results (Seoul, January 28, 2026).", "Growth momentum accelerated further in the fourth quarter.", "The company achieved record-high quarterly performance across all three indicators, with revenue rising 34% to 32.8267 trillion won, operating profit surging 68% to 19.1696 trillion won, and operating margin reaching 58% quarter-on-quarter."]},
  "2026 Q1": {"headline": "2026 Q1 营收 52.58 万亿韩元，首次单季突破 50 万亿；营业利润率 72%。",
              "summary": "SK 海力士公布 2026 年第一季度业绩：营收 52.5763 万亿韩元，营业利润 37.6103 万亿韩元（营业利润率 72%），净利润 40.3459 万亿韩元。",
              "highlights": ["营收 52.5763 万亿韩元，首次单季突破 50 万亿韩元。", "营业利润 37.6103 万亿韩元，营业利润率 72%，均创历史新高。", "净利润 40.3459 万亿韩元，净利率 77%。", "季末现金及等价物 54.3 万亿韩元，净现金 35 万亿韩元。"],
              "outlook": ["公司预计 DRAM 与 NAND 闪存的有利价格环境将持续。"],
              "revEn": "52.5763 trillion won", "opEn": "37.6103 trillion won", "npEn": "40.3459 trillion won",
              "en": ["SK hynix Announces 1Q26 Financial Results (Seoul, April 23, 2026).", "Recorded 52.5763 trillion won in revenue, 37.6103 trillion won in operating profit (with an operating margin of 72%), and 40.3459 trillion won in net profit (with a net margin of 77%) in the first quarter.", "Revenue surpassed 50 trillion won for the first time on a quarterly basis."]},
  "2026 Q2": {"headline": "2026 Q2 营收 79.32 万亿韩元，同比 +257%；营业利润率 76%，创单季历史新高。",
              "summary": "SK 海力士公布 2026 年第二季度业绩：营收 79.3187 万亿韩元，营业利润 60.5426 万亿韩元（营业利润率 76%），净利润 93.9226 万亿韩元，创单季历史新高。",
              "highlights": ["营收与营业利润同比分别增长 257% 和 557%。", "上半年累计营收首次突破 100 万亿韩元。", "季末现金及等价物 88 万亿韩元，净现金 69.4 万亿韩元。"],
              "revEn": "79.3187 trillion won", "opEn": "60.5426 trillion won", "npEn": "93.9226 trillion won",
              "en": ["SK hynix Announces 2Q26 Financial Results (Seoul, July 29, 2026).", "Recorded 79.3187 trillion won in revenues, 60.5426 trillion won in operating profit (with an operating margin of 76%), and 93.9226 trillion won in net profit (with a net margin of 118%), marking an all-time high quarterly performance.", "Revenue and operating profit increased by 257% and 557% year-over-year, respectively."]},
  "2026 Q3": {"headline": "2026 Q3 营收 104.62 万亿韩元，首次单季突破 100 万亿，同比 +328%；营业利润率 80%。",
              "summary": "SK 海力士公布 2026 年第三季度业绩：营收 104.6155 万亿韩元，营业利润 83.3338 万亿韩元（营业利润率 80%），净利润 39.7756 万亿韩元。",
              "highlights": ["营收 104.6155 万亿韩元，首次单季突破 100 万亿韩元。", "营业利润 83.3338 万亿韩元，营业利润率 80%。"],
              "revEn": "104.6155 trillion won", "opEn": "83.3338 trillion won", "npEn": "39.7756 trillion won",
              "en": ["SK hynix Announces 3Q26 Financial Results (Seoul, October 28, 2026).", "Recorded 104.6155 trillion won in revenues, 83.3338 trillion won in operating profit (with an operating margin of 80%), and 39.7756 trillion won in net profit (with a net margin of 38%) in the third quarter.", "Revenue exceeded 100 trillion won for the first time in the company's history."]},
  "FY25": {"headline": "2025 全年营收 97.15 万亿韩元，营业利润 47.21 万亿韩元，均为公司历史最高年度业绩。",
           "summary": "SK 海力士公布 2025 全年业绩：营收 97.1467 万亿韩元，营业利润 47.2063 万亿韩元（营业利润率 49%），净利润 42.9479 万亿韩元，创历史最高年度业绩。",
           "highlights": ["全年营收 97.1467 万亿韩元，较 2024 年增加超过 30 万亿韩元。", "全年营业利润 47.2063 万亿韩元，同比接近翻倍；营业利润率 49%。", "全年净利润 42.9479 万亿韩元，净利率 44%。", "DRAM 方面 HBM 营收同比翻倍以上。"],
           "en": ["SK hynix Announces FY25 Financial Results (Seoul, January 28, 2026).", "Achieved record financial results in 2025 - 97.1467 trillion won in revenue, 47.2063 trillion won in operating profit (with an operating margin of 49%), and 42.9479 trillion won in net profit (with a net margin of 44%).", "FY2024 Revenue: 66.1930 trillion won / FY2024 Operating Profit: 23.4673 trillion won."]},
}

if __name__ == "__main__":
    main()
