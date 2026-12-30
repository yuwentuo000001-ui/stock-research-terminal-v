#!/usr/bin/env python3
"""把 SEC EDGAR XBRL companyfacts 压缩成前端可直接展示的核心财务科目（仅标准库）。

输出每家公司：
  {"n": 公司名, "cur": 报告货币, "tax": "us-gaap"|"ifrs-full",
   "q": [[期末, 期初或"", 营收, 净利润, 稀释EPS, 经营现金流, 现金及等价物, 表单, 申报日], ...],   # 最近季度（离散季度口径）
   "a": [[期末, 期初或"", ...同上...], ...]}                                                   # 最近财年
缺失值为 null。季度口径：利润表取约 3 个月的离散季度；现金流量表若只披露年初至今累计，
则用相邻累计值相减推算单季（Q1 直接取累计）。
"""
from datetime import date

METRICS = {
    "rev": {
        "us-gaap": ["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax", "RevenueFromContractWithCustomerIncludingAssessedTax",
                    "SalesRevenueNet", "SalesRevenueGoodsNet", "RevenuesNetOfInterestExpense", "TotalRevenuesAndOtherIncome",
                    "InterestAndDividendIncomeOperating", "RevenuesExcludingInterestAndDividends"],
        "ifrs-full": ["Revenue", "RevenueFromContractsWithCustomers"],
    },
    "ni": {
        "us-gaap": ["NetIncomeLoss", "ProfitLoss", "NetIncomeLossAvailableToCommonStockholdersBasic"],
        "ifrs-full": ["ProfitLossAttributableToOwnersOfParent", "ProfitLoss"],
    },
    "eps": {
        "us-gaap": ["EarningsPerShareDiluted", "EarningsPerShareBasicAndDiluted", "EarningsPerShareBasic"],
        "ifrs-full": ["DilutedEarningsLossPerShare", "BasicAndDilutedEarningsLossPerShare", "BasicEarningsLossPerShare"],
    },
    "ocf": {
        "us-gaap": ["NetCashProvidedByUsedInOperatingActivities", "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations"],
        "ifrs-full": ["CashFlowsFromUsedInOperatingActivities", "CashFlowsFromUsedInOperatingActivitiesContinuingOperations"],
    },
    "cash": {
        "us-gaap": ["CashAndCashEquivalentsAtCarryingValue", "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents",
                    "CashAndCashEquivalentsAtCarryingValueIncludingDiscontinuedOperations", "Cash"],
        "ifrs-full": ["CashAndCashEquivalents"],
    },
}
ORDER = ["rev", "ni", "eps", "ocf", "cash"]
FORMS = {"10-K", "10-K/A", "10-Q", "10-Q/A", "20-F", "20-F/A", "40-F", "40-F/A", "6-K", "6-K/A", "10-KT", "10-QT"}


def _d(s):
    try:
        y, m, dd = s.split("-")
        return date(int(y), int(m), int(dd))
    except Exception:
        return None


def _days(a, b):
    da, db = _d(a), _d(b)
    return (db - da).days if da and db else None


def _unit_series(facts, ns, tag):
    node = facts.get(ns, {}).get(tag)
    if not node:
        return None, None
    units = node.get("units") or {}
    best = None
    for u, arr in units.items():
        arr2 = [x for x in arr if x.get("form") in FORMS and x.get("end") and x.get("val") is not None]
        if not arr2:
            continue
        latest = max(x["end"] for x in arr2)
        base = u.split("/")[0]
        # 选最新数据所在的货币；同样新时优先美元（ADR 常同时给出本币与美元便利折算）
        key = (latest, 1 if base == "USD" else 0, len(arr2))
        if best is None or key > best[0]:
            best = (key, u, arr2)
    if not best:
        return None, None
    return best[1], best[2]


def _collect(facts, metric):
    """合并同一指标的多个候选标签：以最新数据的标签为主，其余标签补齐缺失期间。"""
    cands = []
    for ns, tags in METRICS[metric].items():
        for pri, tag in enumerate(tags):
            u, arr = _unit_series(facts, ns, tag)
            if arr:
                cands.append((max(x["end"] for x in arr), -pri, ns, tag, u, arr))
    if not cands:
        return None
    cands.sort(reverse=True)
    top = cands[0]
    unit = top[4]
    merged = {}
    # 先放低优先级，再让最新/高优先级覆盖；记录优先级顺序 rank 供后续同 end 择优
    ordered_cands = sorted([c for c in cands if c[4] == unit and c[2] == top[2]], key=lambda c: (c[0], c[1]))
    for rank, c in enumerate(ordered_cands):
        for x in c[5]:
            k = (x.get("start") or "", x["end"])
            prev = merged.get(k)
            cur_key = (x.get("filed") or "", rank)
            prev_key = ((prev.get("filed") or ""), prev.get("_rank", -1)) if prev is not None else ("", -1)
            if prev is None or cur_key >= prev_key:
                rec = dict(x)
                rec["_rank"] = rank
                merged[k] = rec
    return {"ns": top[2], "tag": top[3], "unit": unit, "vals": merged}


def _classify(start, end):
    if not start:
        return "instant"
    n = _days(start, end)
    if n is None:
        return None
    if 60 <= n <= 125:
        return "q"
    if 150 <= n <= 215:
        return "h"
    if 240 <= n <= 305:
        return "n"
    if 330 <= n <= 400:
        return "a"
    return None


def _duration_periods(series, derive=True):
    """返回 {end: {...}} 的离散季度，以及 {end: {...}} 的年度。"""
    quarters, annual, ytd = {}, {}, {}
    if not series:
        return quarters, annual

    def _put_best(bucket, end_key, rec):
        prev = bucket.get(end_key)
        if prev is None:
            bucket[end_key] = rec
            return
        cur_k = (rec.get("filed") or "", rec.get("_rank", -1))
        prev_k = (prev.get("filed") or "", prev.get("_rank", -1))
        if cur_k >= prev_k:
            bucket[end_key] = rec

    for (start, end), x in series["vals"].items():
        c = _classify(start, end)
        rec = {
            "start": start, "end": end, "val": x["val"],
            "form": x.get("form"), "filed": x.get("filed"), "_rank": x.get("_rank", 0),
        }
        if c == "q":
            _put_best(quarters, end, rec)
        elif c == "a":
            _put_best(annual, end, rec)
        elif c in ("h", "n"):
            ytd[(start, end)] = rec
    if derive and ytd:
        # 年初至今累计：同一起点的累计序列，相邻相减得到离散季度
        by_start = {}
        for (start, end), rec in ytd.items():
            by_start.setdefault(start, []).append(rec)
        q1 = {}
        for end, rec in quarters.items():
            q1.setdefault(rec["start"], []).append(rec)
        for start, recs in by_start.items():
            chain = sorted(q1.get(start, []) + recs, key=lambda r: r["end"])
            for i in range(1, len(chain)):
                prev, cur = chain[i - 1], chain[i]
                gap = _days(prev["end"], cur["end"])
                if gap is None or not (60 <= gap <= 125):
                    continue
                if cur["end"] in quarters:
                    continue
                if _classify(cur["start"], cur["end"]) == "q":
                    continue
                quarters[cur["end"]] = {"start": prev["end"], "end": cur["end"], "val": cur["val"] - prev["val"],
                                        "form": cur["form"], "filed": cur["filed"], "derived": True}
    return quarters, annual


def _instant_periods(series, ends_q, ends_a):
    q, a = {}, {}
    if not series:
        return q, a
    for (start, end), x in series["vals"].items():
        if start:
            continue
        rec = {"start": "", "end": end, "val": x["val"], "form": x.get("form"), "filed": x.get("filed")}
        q[end] = rec
        a[end] = rec
    return q, a


def _rnd(v, metric):
    if v is None:
        return None
    if metric == "eps":
        return round(v, 4)
    return int(round(v)) if abs(v - round(v)) < 1e-6 else round(v, 2)


def compact_company(cf, max_q=6, max_a=4):
    facts = cf.get("facts") or {}
    series = {m: _collect(facts, m) for m in ORDER}
    if not any(series.values()):
        return None
    per = {}
    for m in ORDER:
        if m == "cash":
            continue
        per[m] = _duration_periods(series[m], derive=(m in ("ocf", "rev", "ni")))
    # 以营收（其次净利润）的期间作为行
    base = "rev" if series["rev"] else "ni" if series["ni"] else None
    qends, aends = set(), set()
    for m in ("rev", "ni", "eps", "ocf"):
        if m in per:
            qends |= set(per[m][0].keys())
            aends |= set(per[m][1].keys())
    if base:
        # 若营收有季度，避免把只有现金流的奇怪期间也列出来：仍保留，但排序后截断
        pass
    cash_q, cash_a = _instant_periods(series["cash"], qends, aends)
    # 年度期末若也出现在季度里，季度表里仍可展示（第四季度通常不单独披露，所以年度期末一般不在季度集合）
    qends = sorted(qends, reverse=True)[:max_q]
    aends = sorted(aends, reverse=True)[:max_a]

    def row(end, kind):
        vals, starts, forms, fileds, derived = [], [], [], [], False
        for m in ORDER:
            if m == "cash":
                rec = (cash_q if kind == "q" else cash_a).get(end)
            else:
                rec = per[m][0 if kind == "q" else 1].get(end)
            vals.append(_rnd(rec["val"], m) if rec else None)
            if rec:
                starts.append(rec.get("start") or "")
                forms.append(rec.get("form") or "")
                fileds.append(rec.get("filed") or "")
                derived = derived or bool(rec.get("derived"))
        if all(v is None for v in vals):
            return None
        start = ""
        nz = [s for s in starts if s]
        if nz:
            start = min(nz)
        form = max(sorted(set(forms)), key=forms.count) if forms else ""
        filed = max(fileds) if fileds else ""
        r = [end, start] + vals + [form, filed]
        if derived:
            r.append(1)
        return r

    q = [r for r in (row(e, "q") for e in qends) if r]
    a = [r for r in (row(e, "a") for e in aends) if r]
    if not q and not a:
        return None
    units = [series[m]["unit"].split("/")[0] for m in ("rev", "ni", "ocf", "cash") if series[m]]
    cur = units[0] if units else "USD"
    tax = next((series[m]["ns"] for m in ORDER if series[m]), "us-gaap")
    out = {"n": cf.get("entityName") or "", "cur": cur, "tax": tax}
    if q:
        out["q"] = q
    if a:
        out["a"] = a
    return out
