#!/usr/bin/env python3
"""构建全美股公司筛选索引 data/us_screener.json（仅标准库）。

数据来源（全部来自美国证监会 SEC EDGAR 官方公开接口，零编造）：
  1. data/universe.json：NASDAQ Trader 全美股证券名单（NASDAQ / NYSE / AMEX）
  2. data/sec_cik.json：SEC 官方 company_tickers.json 映射（代码 -> 10 位 CIK）
  3. SEC EDGAR XBRL Frames API（https://data.sec.gov/api/xbrl/frames/us-gaap/<tag>/USD/<period>.json）
     覆盖最近两个完整日历年度（如 CY2025、CY2024）及期末资产负债表快照明细：
       - 经营现金流（OCF）：NetCashProvidedByUsedInOperatingActivities（缺失时回退 ContinuingOperations）
       - 资本开支（CapEx）：PaymentsToAcquirePropertyPlantAndEquipment
       - 营收（Revenue）：RevenueFromContractWithCustomerExcludingAssessedTax / Revenues / SalesRevenueNet
       - 净利润（Net Income）：NetIncomeLoss / ProfitLoss
       - 毛利（Gross Profit）：GrossProfit
       - 现金及等价物：CashAndCashEquivalentsAtCarryingValue（缺失时回退 CashCashEquivalentsRestrictedCash...）
       - 总资产 / 总负债 / 股东权益：Assets / Liabilities / StockholdersEquity
       - 研发费用：ResearchAndDevelopmentExpense
  4. data/sec_xbrl_shards/*.json：对 Frames 未覆盖的 USD 口径美股（含部分 IFRS 美元申报主体）做补充。

任何网络异常均尽量保留已有有效数据并以非破坏方式退出。
"""
import gzip
import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DATA = os.path.join(ROOT, "data")

UNIVERSE_PATH = os.path.join(DATA, "universe.json")
CIK_PATH = os.path.join(DATA, "sec_cik.json")
SHARD_DIR = os.path.join(DATA, "sec_xbrl_shards")
OUT_PATH = os.path.join(DATA, "us_screener.json")

FRAMES_URL = "https://data.sec.gov/api/xbrl/frames/us-gaap/{tag}/USD/{period}.json"
SEC_UA = os.environ.get("SEC_USER_AGENT") or "StockResearchTerminal/1.0 (yuwentuo000001-ui@example.com)"

# 按优先级排列的官方 US-GAAP 科目
DURATION_TAGS = {
    "ocf": [
        "NetCashProvidedByUsedInOperatingActivities",
        "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations",
    ],
    "capex": [
        "PaymentsToAcquirePropertyPlantAndEquipment",
        "PaymentsToAcquireProductiveAssets",
    ],
    "rev": [
        "RevenueFromContractWithCustomerExcludingAssessedTax",
        "Revenues",
        "SalesRevenueNet",
        "RevenueFromContractWithCustomerIncludingAssessedTax",
    ],
    "ni": [
        "NetIncomeLoss",
        "ProfitLoss",
    ],
    "gp": [
        "GrossProfit",
    ],
    "rd": [
        "ResearchAndDevelopmentExpense",
    ],
}

INSTANT_TAGS = {
    "cash": [
        "CashAndCashEquivalentsAtCarryingValue",
        "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents",
    ],
    "assets": [
        "Assets",
    ],
    "liab": [
        "Liabilities",
    ],
    "eq": [
        "StockholdersEquity",
    ],
}

FIELDS = [
    "sym", "cik", "ex", "period", "end",
    "ocf", "capex", "fcf",
    "rev", "revPrev", "revYoY",
    "ni", "gp", "gm", "nm",
    "cash", "assets", "liab", "eq", "dta",
    "rd", "accn", "loc",
]


def log(*a):
    print("[screener]", *a, flush=True)


def now_iso():
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def fetch_frame(tag, period, timeout=45):
    url = FRAMES_URL.format(tag=tag, period=period)
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": SEC_UA,
            "Accept-Encoding": "gzip, deflate",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            if r.headers.get("Content-Encoding") == "gzip":
                raw = gzip.decompress(raw)
            obj = json.loads(raw)
            return obj.get("data", [])
    except urllib.error.HTTPError as e:
        if e.code == 404:
            log(f"404 (skip): {tag} {period}")
            return []
        log(f"HTTP {e.code} on {tag} {period}: {e}")
        return []
    except Exception as e:
        log(f"ERR on {tag} {period}: {e}")
        return []


def cik10(v):
    try:
        return str(int(v)).zfill(10)
    except Exception:
        s = "".join(ch for ch in str(v) if ch.isdigit())
        return s.zfill(10) if s else ""


def ticker_variants(sym):
    s = str(sym or "").strip().upper()
    out = [s]
    for a, b in ((".", "-"), ("-", "."), ("/", "-"), ("/", ".")):
        if a in s:
            v = s.replace(a, b)
            if v not in out:
                out.append(v)
    return out


def round1(x):
    if x is None:
        return None
    return round(float(x), 1)


def build():
    if not os.path.exists(UNIVERSE_PATH) or not os.path.exists(CIK_PATH):
        log("Missing universe.json or sec_cik.json, aborting.")
        return 1

    with open(UNIVERSE_PATH, "r", encoding="utf-8") as f:
        universe = json.load(f)
    with open(CIK_PATH, "r", encoding="utf-8") as f:
        cik_data = json.load(f)

    cik_map = cik_data.get("map", {})

    # 收集全美股列表：universe.json 中 market == "US"
    # items 格式：[symbol, nameZh, nameEn, exchange, market]
    us_items = []
    cik_to_syms = {}
    for row in universe.get("rows", []):
        if len(row) < 5 or row[4] != "US":
            continue
        sym, _zh, _en, ex, _mkt = row[0], row[1], row[2], row[3], row[4]
        c = ""
        for v in ticker_variants(sym):
            if v in cik_map:
                c = cik10(cik_map[v])
                break
        us_items.append((sym, ex, c))
        if c:
            cik_to_syms.setdefault(c, []).append((sym, ex))

    log(f"Loaded {len(us_items)} US tickers from universe.json; {len(cik_to_syms)} unique CIKs matched.")

    cur_year = datetime.now(timezone.utc).year
    # 最近两个完整日历年度（如 2026 年 -> CY2025, CY2024）
    years = [cur_year - 1, cur_year - 2]
    dur_periods = [f"CY{y}" for y in years]
    inst_periods = [f"CY{y}Q4I" for y in years]

    # 按 period -> metric -> cik10 -> {val, end, accn, loc}
    dur_store = {p: {k: {} for k in DURATION_TAGS} for p in dur_periods}
    inst_store = {p: {k: {} for k in INSTANT_TAGS} for p in inst_periods}

    req_count = 0
    for p in dur_periods:
        for metric, tags in DURATION_TAGS.items():
            target = dur_store[p][metric]
            for tag in tags:
                rows = fetch_frame(tag, p)
                req_count += 1
                time.sleep(0.18)
                for r in rows:
                    c = cik10(r.get("cik"))
                    if not c or c not in cik_to_syms:
                        continue
                    if c in target:
                        continue  # 高优先级 tag 已有则不覆盖
                    val = r.get("val")
                    if not isinstance(val, (int, float)):
                        continue
                    target[c] = {
                        "val": val,
                        "end": str(r.get("end") or ""),
                        "accn": str(r.get("accn") or ""),
                        "loc": str(r.get("loc") or ""),
                    }
            log(f"  {p} {metric}: {len(target)} US CIKs")

    for p in inst_periods:
        for metric, tags in INSTANT_TAGS.items():
            target = inst_store[p][metric]
            for tag in tags:
                rows = fetch_frame(tag, p)
                req_count += 1
                time.sleep(0.18)
                for r in rows:
                    c = cik10(r.get("cik"))
                    if not c or c not in cik_to_syms:
                        continue
                    if c in target:
                        continue
                    val = r.get("val")
                    if not isinstance(val, (int, float)):
                        continue
                    target[c] = {
                        "val": val,
                        "end": str(r.get("end") or ""),
                        "accn": str(r.get("accn") or ""),
                        "loc": str(r.get("loc") or ""),
                    }
            log(f"  {p} {metric}: {len(target)} US CIKs")

    log(f"Fetched {req_count} SEC EDGAR XBRL frames.")

    # 读取本地 sec_xbrl_shards 作为补充（针对 Frames 未覆盖的 USD 口径主体，如 IFRS 美元申报美股）
    shard_by_sym = {}
    if os.path.isdir(SHARD_DIR):
        for fn in os.listdir(SHARD_DIR):
            if not fn.endswith(".json"):
                continue
            try:
                with open(os.path.join(SHARD_DIR, fn), "r", encoding="utf-8") as f:
                    sd = json.load(f)
                ciks_map = sd.get("ciks", {})
                t_map = sd.get("tickers", {})
                for sym_k, cik_v in t_map.items():
                    v = ciks_map.get(cik_v)
                    if isinstance(v, dict) and v.get("cur") == "USD":
                        shard_by_sym[sym_k] = v
            except Exception:
                pass
    log(f"Loaded {len(shard_by_sym)} USD companies from local sec_xbrl_shards for supplemental coverage.")

    p_new, p_old = dur_periods[0], dur_periods[1]
    i_new, i_old = inst_periods[0], inst_periods[1]

    rows_out = []
    ocf_pos = 0
    ocf_neg = 0
    fcf_pos = 0
    fcf_neg = 0

    for sym, ex, c in us_items:
        rec = None
        if c:
            # 优先使用较新年度（p_new）的经营现金流 / 营收 / 净利润；若该年度无数据则回退 p_old
            has_new = any(c in dur_store[p_new][m] for m in ("ocf", "rev", "ni"))
            has_old = any(c in dur_store[p_old][m] for m in ("ocf", "rev", "ni"))
            has_inst_new = any(c in inst_store[i_new][m] for m in ("cash", "assets", "liab"))
            has_inst_old = any(c in inst_store[i_old][m] for m in ("cash", "assets", "liab"))

            if has_new or has_old or has_inst_new or has_inst_old:
                p_use = p_new if has_new else (p_old if has_old else (p_new if has_inst_new else p_old))
                i_use = i_new if (p_use == p_new and has_inst_new) else (i_old if has_inst_old else i_new)

                def get_d(p, m):
                    x = dur_store[p][m].get(c)
                    return x["val"] if x else None

                def get_i(p, m):
                    x = inst_store[p][m].get(c)
                    return x["val"] if x else None

                ocf = get_d(p_use, "ocf")
                capex = get_d(p_use, "capex")
                # US-GAAP PaymentsToAcquirePropertyPlantAndEquipment 为正向现金流出，偶尔有负数冲回，取原值相减（仅当两者同时存在）
                fcf = (ocf - capex) if (ocf is not None and capex is not None) else None

                rev = get_d(p_use, "rev")
                rev_prev = get_d(p_old, "rev") if p_use == p_new else None
                rev_yoy = round1((rev - rev_prev) / rev_prev * 100.0) if (rev is not None and rev_prev is not None and rev_prev > 0) else None

                ni = get_d(p_use, "ni")
                gp = get_d(p_use, "gp")
                gm = round1(gp / rev * 100.0) if (gp is not None and rev is not None and rev > 0) else None
                nm = round1(ni / rev * 100.0) if (ni is not None and rev is not None and rev > 0) else None

                cash = get_i(i_use, "cash")
                assets = get_i(i_use, "assets")
                liab = get_i(i_use, "liab")
                eq = get_i(i_use, "eq")
                dta = round1(liab / assets * 100.0) if (liab is not None and assets is not None and assets > 0) else None
                rd = get_d(p_use, "rd")

                # 提取 end / accn / loc
                meta_src = (
                    dur_store[p_use]["ocf"].get(c)
                    or dur_store[p_use]["rev"].get(c)
                    or dur_store[p_use]["ni"].get(c)
                    or inst_store[i_use]["assets"].get(c)
                    or inst_store[i_use]["cash"].get(c)
                    or {}
                )
                rec = [
                    sym, c, ex, p_use, meta_src.get("end", ""),
                    ocf, capex, fcf,
                    rev, rev_prev, rev_yoy,
                    ni, gp, gm, nm,
                    cash, assets, liab, eq, dta,
                    rd, meta_src.get("accn", ""), meta_src.get("loc", ""),
                ]

        # 若 Frames 未覆盖，尝试用本地 sec_xbrl_shards 中的 USD 年报补充
        if rec is None:
            sh = None
            for v in ticker_variants(sym):
                if v in shard_by_sym:
                    sh = shard_by_sym[v]
                    break
            if sh and sh.get("a"):
                # a: [[end, start, rev, ni, eps, ocf, cash, form, filed], ...]（通常按时间倒序或正序，取最新）
                ann = sorted([r for r in sh["a"] if r and r[0]], key=lambda r: r[0], reverse=True)
                if ann:
                    latest = ann[0]
                    prev = ann[1] if len(ann) > 1 else None
                    end_d = str(latest[0] or "")
                    rev = latest[2] if len(latest) > 2 else None
                    ni = latest[3] if len(latest) > 3 else None
                    ocf = latest[5] if len(latest) > 5 else None
                    cash = latest[6] if len(latest) > 6 else None
                    rev_prev = prev[2] if (prev and len(prev) > 2) else None
                    if any(x is not None for x in (ocf, rev, ni, cash)):
                        rev_yoy = round1((rev - rev_prev) / rev_prev * 100.0) if (rev is not None and rev_prev is not None and rev_prev > 0) else None
                        nm = round1(ni / rev * 100.0) if (ni is not None and rev is not None and rev > 0) else None
                        fy = "FY" + end_d[:4] if len(end_d) >= 4 else "FY"
                        rec = [
                            sym, c, ex, fy, end_d,
                            ocf, None, None,
                            rev, rev_prev, rev_yoy,
                            ni, None, None, nm,
                            cash, None, None, None, None,
                            None, "", "",
                        ]

        if rec is not None:
            rows_out.append(rec)
            if rec[5] is not None:
                if rec[5] > 0:
                    ocf_pos += 1
                elif rec[5] < 0:
                    ocf_neg += 1
            if rec[7] is not None:
                if rec[7] > 0:
                    fcf_pos += 1
                elif rec[7] < 0:
                    fcf_neg += 1

    # 默认按经营现金流降序排列（空值排在后面），便于前端直接展示头部公司
    rows_out.sort(key=lambda r: (r[5] is not None, r[5] if r[5] is not None else -1e30, r[8] if r[8] is not None else -1e30), reverse=True)

    payload = {
        "updatedAt": now_iso(),
        "source": "SEC EDGAR 官方 XBRL Frames API（data.sec.gov/api/xbrl/frames）与 SEC Company Facts",
        "sourceUrl": "https://www.sec.gov/edgar/sec-api-documentation",
        "periods": dur_periods,
        "universeUsCount": len(us_items),
        "coveredCount": len(rows_out),
        "ocfPositiveCount": ocf_pos,
        "ocfNegativeCount": ocf_neg,
        "fcfPositiveCount": fcf_pos,
        "fcfNegativeCount": fcf_neg,
        "fields": FIELDS,
        "rows": rows_out,
    }

    tmp = OUT_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, OUT_PATH)

    sz = os.path.getsize(OUT_PATH)
    log(
        f"Wrote {OUT_PATH} ({sz/1024:.1f} KB): "
        f"{len(rows_out)} / {len(us_items)} US companies covered | "
        f"OCF+: {ocf_pos}, OCF-: {ocf_neg} | FCF+: {fcf_pos}, FCF-: {fcf_neg}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(build())
