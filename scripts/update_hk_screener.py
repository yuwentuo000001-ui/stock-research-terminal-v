#!/usr/bin/env python3
"""构建全港股公司筛选索引 data/hk_screener.json（仅标准库）。

数据来源（全部来自港交所上市公司经审计年报公开汇编接口，零编造）：
  1. data/universe.json：港交所（HKEX）全港股名单（market == "HK"）
  2. 东方财富数据中心港股 F10 全市场年报公开接口（datacenter-web.eastmoney.com/api/data/v1/get）：
       - 主要财务指标（RPT_HKF10_FN_MAININDICATOR，DATE_TYPE_CODE="001"）：
         经营现金流净额（NETCASH_OPERATE）、营业收入（OPERATE_INCOME / OPERATE_INCOME_SQ / OPERATE_INCOME_YOY）、
         归母净利润（HOLDER_PROFIT）、毛利率（GROSS_PROFIT_RATIO）、净利率（NET_PROFIT_RATIO）、ROE（ROE_AVG）、
         期末现金（END_CASH）、总资产（TOTAL_ASSETS）、总负债（TOTAL_LIABILITIES）、股东权益（TOTAL_PARENT_EQUITY）、
         资产负债率（DEBT_ASSET_RATIO）、每股派息港币（DPS_HKD）、股息率（DIVIDEND_RATE）、机构类型（ORG_TYPE）
       - 现金流量表（RPT_HKF10_FN_CASHFLOW_PC，DATE_TYPE_CODE="001"）：
         购建固定资产、购建无形资产及其他资产（汇总计算资本开支 CapEx 与自由现金流 FCF = OCF − CapEx）
       - 公司概况（RPT_HKF10_INFO_ORGPROFILE）：所属行业（BELONG_INDUSTRY）

口径说明：
  - 港股上市公司存在 12/31、03/31、06/30、09/30 等不同财年截止日，按最近两个完整年度拉取并取每家公司最新经审计年报。
  - 东方财富港股 F10 财报金额字段均按报告期汇率统一折算为人民币（CNY），便于港股跨财报币种公司横向筛选对比；
    每股派息（dpsHkd）为港元口径。
  - 任何网络异常均保留已有有效数据并以非破坏方式退出。
"""
import concurrent.futures
import json
import math
import os
import sys
import threading
import time
import urllib.parse
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
if HERE not in sys.path:
    sys.path.insert(0, HERE)
from _common import atomic_write_json, http_get_bytes, read_json  # noqa: E402

DATA = os.path.join(ROOT, "data")
UNIVERSE_PATH = os.path.join(DATA, "universe.json")
OUT_PATH = os.path.join(DATA, "hk_screener.json")

EM_API = "https://datacenter-web.eastmoney.com/api/data/v1/get"
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)

PAGE_SIZE = 500

MAIN_COLUMNS = (
    "SECURITY_CODE,SECUCODE,REPORT_DATE,REPORT_TYPE,ORG_TYPE,"
    "OPERATE_INCOME,OPERATE_INCOME_SQ,OPERATE_INCOME_YOY,"
    "HOLDER_PROFIT,GROSS_PROFIT_RATIO,NET_PROFIT_RATIO,ROE_AVG,"
    "NETCASH_OPERATE,END_CASH,TOTAL_ASSETS,TOTAL_LIABILITIES,"
    "TOTAL_PARENT_EQUITY,DEBT_ASSET_RATIO,DPS_HKD,DIVIDEND_RATE"
)
CAPEX_COLUMNS = "SECURITY_CODE,REPORT_DATE,STD_ITEM_NAME,AMOUNT"
ORG_COLUMNS = "SECURITY_CODE,BELONG_INDUSTRY"

FIELDS = [
    "sym", "code", "ex", "period", "end",
    "ocf", "capex", "fcf",
    "rev", "revPrev", "revYoY",
    "ni", "gm", "nm", "roe",
    "cash", "assets", "liab", "eq", "dta",
    "ind", "dpsHkd", "divRate", "orgType", "capexPartial",
]

_REQ_LOCK = threading.Lock()
_LAST_REQ_TS = 0.0
_MIN_INTERVAL = 0.12
_ERR_LOCK = threading.Lock()
FETCH_ERRORS = 0


def log(*a):
    print("[hk_screener]", *a, flush=True)


def now_iso():
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def num_or_none(v):
    if isinstance(v, bool) or v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v) if math.isfinite(v) else None
    try:
        x = float(v)
        return x if math.isfinite(x) else None
    except Exception:
        return None


def round_num(v, ndigits=2):
    if v is None:
        return None
    x = round(float(v), ndigits)
    if ndigits == 0 or x.is_integer():
        return int(x)
    return x


def round1(v):
    if v is None:
        return None
    return round(float(v), 1)


def round2(v):
    if v is None:
        return None
    return round(float(v), 2)


def clean_date(v):
    s = str(v or "").strip()
    if len(s) >= 10 and s[4] == "-" and s[7] == "-":
        return s[:10]
    return ""


def hk_code5(sym):
    """将 universe.json 中的 0700.HK / 0005.HK 转为东方财富 5 位代码 00700 / 00005。"""
    s = str(sym or "").strip().upper()
    if s.endswith(".HK"):
        s = s[:-3]
    if not s or not s.isdigit():
        return ""
    return s.zfill(5)


def is_financial_hk(org_type, ind):
    s = f"{org_type or ''} {ind or ''}"
    return any(k in s for k in ("银行", "保险", "证券", "其他金融", "多元金融", "信托"))


def _record_error():
    global FETCH_ERRORS
    with _ERR_LOCK:
        FETCH_ERRORS += 1


def fetch_page(report_name, columns, filt, page_num, sort_cols="SECURITY_CODE", sort_types="1", timeout=35):
    global _LAST_REQ_TS
    with _REQ_LOCK:
        now = time.monotonic()
        wait = _MIN_INTERVAL - (now - _LAST_REQ_TS)
        if wait > 0:
            time.sleep(wait)
        _LAST_REQ_TS = time.monotonic()

    q = {
        "pageSize": str(PAGE_SIZE),
        "pageNumber": str(page_num),
        "reportName": report_name,
        "columns": columns,
    }
    if filt:
        q["filter"] = filt
    if sort_cols:
        q["sortColumns"] = sort_cols
        q["sortTypes"] = sort_types

    url = f"{EM_API}?{urllib.parse.urlencode(q)}"
    try:
        _status, raw = http_get_bytes(
            url,
            headers={
                "User-Agent": UA,
                "Accept": "application/json, text/plain, */*",
                "Accept-Encoding": "gzip, deflate",
                "Referer": "https://emweb.securities.eastmoney.com/",
            },
            timeout=timeout,
            tries=4,
            backoff=1.8,
            no_retry_codes=(400, 404),
        )
        doc = json.loads(raw.decode("utf-8", errors="replace"))
        if not doc.get("success"):
            msg = str(doc.get("message") or "")
            if "为空" in msg or doc.get("code") == 9201:
                return [], 0
            _record_error()
            log(f"API non-success on {report_name} p{page_num}: {msg}")
            return [], 0
        res = doc.get("result") or {}
        return res.get("data") or [], int(res.get("pages") or 0)
    except Exception as e:
        _record_error()
        log(f"ERR on {report_name} p{page_num}: {e}")
        return [], 0


def fetch_all_pages(report_name, columns, filt, sort_cols="SECURITY_CODE", sort_types="1", max_workers=3):
    first_rows, total_pages = fetch_page(report_name, columns, filt, 1, sort_cols=sort_cols, sort_types=sort_types)
    if not first_rows or total_pages <= 0:
        return []
    rows = list(first_rows)
    if total_pages > 1:
        with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
            futs = [
                pool.submit(fetch_page, report_name, columns, filt, pn, sort_cols, sort_types)
                for pn in range(2, total_pages + 1)
            ]
            for fut in concurrent.futures.as_completed(futs):
                chunk, _ = fut.result()
                if chunk:
                    rows.extend(chunk)
    log(f"  {report_name}: fetched {len(rows)} rows ({total_pages} pages)")
    return rows


def build_hk_rows(hk_items, main_rows, capex_rows, org_rows):
    """纯组装函数：将三表原始行按港股名单聚合并计算指标，供主流程与单测共用。"""
    valid_codes = {code5 for _sym, code5, _ex in hk_items}

    # 1. 行业映射（code5 -> BELONG_INDUSTRY）
    ind_map = {}
    for r in org_rows or []:
        if not isinstance(r, dict):
            continue
        code5 = str(r.get("SECURITY_CODE") or "").strip().zfill(5)
        if code5 not in valid_codes:
            continue
        ind = str(r.get("BELONG_INDUSTRY") or "").strip()
        if ind and code5 not in ind_map:
            ind_map[code5] = ind

    # 2. 按 (code5, report_date) 分别汇总「购建固定资产」与「购建无形资产及其他资产」
    #    仅当存在「购建固定资产」单列披露时才计算完整 FCF；若仅含无形资产开支，置 fcf=None 并标记 capexPartial=1 避免高估 FCF
    ppe_map = {}
    intang_map = {}
    for r in capex_rows or []:
        if not isinstance(r, dict):
            continue
        code5 = str(r.get("SECURITY_CODE") or "").strip().zfill(5)
        if code5 not in valid_codes:
            continue
        rd = clean_date(r.get("REPORT_DATE"))
        amt = num_or_none(r.get("AMOUNT"))
        if not rd or amt is None:
            continue
        item_name = str(r.get("STD_ITEM_NAME") or "").strip()
        key = (code5, rd)
        if item_name == "购建固定资产":
            ppe_map[key] = ppe_map.get(key, 0.0) + abs(amt)
        elif item_name == "购建无形资产及其他资产":
            intang_map[key] = intang_map.get(key, 0.0) + abs(amt)

    # 3. 每只港股按 REPORT_DATE 保留最新完整年报（并保留次新年度作 revPrev 兜底）
    by_code = {}
    for r in main_rows or []:
        if not isinstance(r, dict):
            continue
        code5 = str(r.get("SECURITY_CODE") or "").strip().zfill(5)
        if code5 not in valid_codes:
            continue
        rd = clean_date(r.get("REPORT_DATE"))
        if not rd:
            continue
        bucket = by_code.setdefault(code5, {})
        if rd not in bucket:
            bucket[rd] = r

    rows_out = []
    ocf_pos = 0
    ocf_neg = 0
    fcf_pos = 0
    fcf_neg = 0
    capex_partial_cnt = 0
    fy_counts = {}

    for sym, code5, ex in hk_items:
        rd_map = by_code.get(code5)
        if not rd_map:
            continue
        sorted_rds = sorted(rd_map.keys(), reverse=True)
        rd_use = sorted_rds[0]
        row = rd_map[rd_use]
        prev_row = rd_map[sorted_rds[1]] if len(sorted_rds) >= 2 else None

        ocf = num_or_none(row.get("NETCASH_OPERATE"))
        key_rd = (code5, rd_use)
        if key_rd in ppe_map:
            capex = ppe_map[key_rd] + intang_map.get(key_rd, 0.0)
            fcf = (ocf - capex) if ocf is not None else None
            capex_partial = 0
        elif key_rd in intang_map:
            capex = intang_map[key_rd]
            fcf = None
            capex_partial = 1
            capex_partial_cnt += 1
        else:
            capex = None
            fcf = None
            capex_partial = 0

        rev = num_or_none(row.get("OPERATE_INCOME"))
        rev_prev = num_or_none(row.get("OPERATE_INCOME_SQ"))
        if rev_prev is None and prev_row:
            rev_prev = num_or_none(prev_row.get("OPERATE_INCOME"))
        rev_yoy = None
        if rev is not None and rev_prev is not None and rev_prev > 0:
            raw_yoy = (rev - rev_prev) / rev_prev * 100.0
            if -1000.0 <= raw_yoy <= 10000.0:
                rev_yoy = round1(raw_yoy)
        if rev_yoy is None:
            api_yoy = num_or_none(row.get("OPERATE_INCOME_YOY"))
            if api_yoy is not None and -1000.0 <= api_yoy <= 10000.0:
                rev_yoy = round1(api_yoy)

        ni = num_or_none(row.get("HOLDER_PROFIT"))
        org_type = str(row.get("ORG_TYPE") or "").strip()
        ind = ind_map.get(code5, "")
        is_fin = is_financial_hk(org_type, ind)

        gm = None
        if not is_fin:
            raw_gm = num_or_none(row.get("GROSS_PROFIT_RATIO"))
            if raw_gm is not None and -200.0 <= raw_gm <= 100.0:
                gm = round1(raw_gm)

        nm = None
        raw_nm = num_or_none(row.get("NET_PROFIT_RATIO"))
        if raw_nm is not None and -500.0 <= raw_nm <= 500.0:
            nm = round1(raw_nm)
        elif ni is not None and rev is not None and rev > 0:
            raw_nm2 = ni / rev * 100.0
            if -500.0 <= raw_nm2 <= 500.0:
                nm = round1(raw_nm2)

        roe = None
        raw_roe = num_or_none(row.get("ROE_AVG"))
        if raw_roe is not None and -500.0 <= raw_roe <= 500.0:
            roe = round1(raw_roe)

        cash = num_or_none(row.get("END_CASH"))
        assets = num_or_none(row.get("TOTAL_ASSETS"))
        liab = num_or_none(row.get("TOTAL_LIABILITIES"))
        eq = num_or_none(row.get("TOTAL_PARENT_EQUITY"))
        dta = num_or_none(row.get("DEBT_ASSET_RATIO"))
        if dta is not None and 0.0 <= dta <= 500.0:
            dta = round1(dta)
        elif liab is not None and assets is not None and assets > 0:
            dta = round1(liab / assets * 100.0)
        else:
            dta = None

        dps_hkd = num_or_none(row.get("DPS_HKD"))
        if dps_hkd is not None and dps_hkd <= 0:
            dps_hkd = None
        div_rate = num_or_none(row.get("DIVIDEND_RATE"))
        if div_rate is not None and not (0.0 < div_rate <= 100.0):
            div_rate = None

        if all(x is None for x in (ocf, rev, ni, cash, assets)):
            continue

        fy_label = "FY" + rd_use[:4]
        fy_counts[fy_label] = fy_counts.get(fy_label, 0) + 1

        rec = [
            sym, code5, ex or "HKEX", fy_label, rd_use,
            round_num(ocf, 0), round_num(capex, 0), round_num(fcf, 0),
            round_num(rev, 0), round_num(rev_prev, 0), rev_yoy,
            round_num(ni, 0), gm, nm, roe,
            round_num(cash, 0), round_num(assets, 0), round_num(liab, 0), round_num(eq, 0), dta,
            ind, round_num(dps_hkd, 4) if dps_hkd is not None else None, round2(div_rate), org_type, capex_partial,
        ]
        rows_out.append(rec)

        if ocf is not None:
            if ocf > 0:
                ocf_pos += 1
            elif ocf < 0:
                ocf_neg += 1
        if fcf is not None:
            if fcf > 0:
                fcf_pos += 1
            elif fcf < 0:
                fcf_neg += 1

    rows_out.sort(key=lambda r: (r[5] is None, -(r[5] or 0), r[0]))
    periods = sorted(fy_counts.keys(), reverse=True)
    return {
        "rows": rows_out,
        "periods": periods,
        "ocf_pos": ocf_pos,
        "ocf_neg": ocf_neg,
        "fcf_pos": fcf_pos,
        "fcf_neg": fcf_neg,
        "capex_partial": capex_partial_cnt,
    }


def should_keep_existing(prev_doc, built, fetch_errors):
    """上游分页故障保护：防止半残覆盖率或缺失 CapEx 数据覆写现有港股筛选索引。"""
    rows_out = built.get("rows") or []
    if len(rows_out) < 500:
        return True, f"covered HK companies too few ({len(rows_out)}, errors={fetch_errors})"
    if isinstance(prev_doc, dict) and fetch_errors > 0:
        prev_covered = int(prev_doc.get("coveredCount") or 0)
        if prev_covered >= 500 and len(rows_out) < int(prev_covered * 0.8):
            return (
                True,
                f"coverage dropped sharply ({len(rows_out)} < 80% of prev {prev_covered}, errors={fetch_errors})",
            )
        prev_fcf = int(prev_doc.get("fcfPositiveCount") or 0) + int(prev_doc.get("fcfNegativeCount") or 0)
        cur_fcf = int(built.get("fcf_pos") or 0) + int(built.get("fcf_neg") or 0)
        if prev_fcf >= 200 and cur_fcf < int(prev_fcf * 0.5):
            return (
                True,
                f"FCF coverage dropped sharply ({cur_fcf} < 50% of prev {prev_fcf}, errors={fetch_errors})",
            )
    return False, ""


def build():
    global FETCH_ERRORS
    FETCH_ERRORS = 0

    if not os.path.exists(UNIVERSE_PATH):
        log("Missing universe.json, aborting.")
        return 1

    with open(UNIVERSE_PATH, "r", encoding="utf-8") as f:
        universe = json.load(f)

    hk_items = []
    seen_sym = set()
    for row in universe.get("rows", []):
        if not isinstance(row, list) or len(row) < 5 or row[4] != "HK":
            continue
        sym = str(row[0] or "").strip().upper()
        ex = str(row[3] or "HKEX").strip().upper() or "HKEX"
        code5 = hk_code5(sym)
        if not sym or not code5 or sym in seen_sym:
            continue
        seen_sym.add(sym)
        hk_items.append((sym, code5, ex))

    if len(hk_items) < 500:
        log(f"HK universe too small ({len(hk_items)}), aborting.")
        return 1

    log(f"Loaded {len(hk_items)} HK tickers from universe.json.")

    cur_year = datetime.now(timezone.utc).year
    start_date = f"{cur_year - 2}-01-01"

    main_filt = f'(DATE_TYPE_CODE="001")(REPORT_DATE>=\'{start_date}\')'
    capex_filt = (
        f'(DATE_TYPE_CODE="001")(REPORT_DATE>=\'{start_date}\')'
        '(STD_ITEM_NAME in ("购建固定资产","购建无形资产及其他资产"))'
    )

    main_rows = fetch_all_pages(
        "RPT_HKF10_FN_MAININDICATOR",
        MAIN_COLUMNS,
        main_filt,
        sort_cols="REPORT_DATE,SECURITY_CODE",
        sort_types="-1,1",
    )
    capex_rows = fetch_all_pages(
        "RPT_HKF10_FN_CASHFLOW_PC",
        CAPEX_COLUMNS,
        capex_filt,
        sort_cols="REPORT_DATE,SECURITY_CODE",
        sort_types="-1,1",
    )
    org_rows = fetch_all_pages(
        "RPT_HKF10_INFO_ORGPROFILE",
        ORG_COLUMNS,
        "",
        sort_cols="SECURITY_CODE",
        sort_types="1",
    )

    built = build_hk_rows(hk_items, main_rows, capex_rows, org_rows)
    rows_out = built["rows"]

    prev_doc = read_json(OUT_PATH, None) if os.path.exists(OUT_PATH) else None
    keep_old, keep_reason = should_keep_existing(prev_doc, built, FETCH_ERRORS)
    if keep_old:
        log(f"Keeping existing hk_screener.json: {keep_reason}.")
        return 0 if os.path.exists(OUT_PATH) else 1

    payload = {
        "updatedAt": now_iso(),
        "source": "东方财富数据中心港股 F10 年报主要财务指标与现金流量表（港交所上市公司经审计年报汇编）",
        "sourceUrl": "https://emweb.securities.eastmoney.com/PC_HKF10/FinancialAnalysis/index",
        "currency": "CNY",
        "currencyNote": "财报金额由东方财富港股 F10 按报告期汇率统一折算为人民币（CNY）便于横向比较；每股派息 dpsHkd 为港元（HKD）",
        "universeHkCount": len(hk_items),
        "coveredCount": len(rows_out),
        "ocfPositiveCount": built["ocf_pos"],
        "ocfNegativeCount": built["ocf_neg"],
        "fcfPositiveCount": built["fcf_pos"],
        "fcfNegativeCount": built["fcf_neg"],
        "capexPartialCount": built["capex_partial"],
        "periods": built["periods"],
        "fields": FIELDS,
        "rows": rows_out,
    }

    atomic_write_json(OUT_PATH, payload, separators=(",", ":"))
    size_kb = os.path.getsize(OUT_PATH) / 1024.0
    log(
        f"Wrote {OUT_PATH}: {len(rows_out)}/{len(hk_items)} HK companies "
        f"(OCF+={built['ocf_pos']}, OCF-={built['ocf_neg']}, "
        f"FCF+={built['fcf_pos']}, FCF-={built['fcf_neg']}, "
        f"capexPartial={built['capex_partial']}), {size_kb:.1f} KB, errors={FETCH_ERRORS}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(build())
