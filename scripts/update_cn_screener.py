#!/usr/bin/env python3
"""构建全 A 股公司筛选索引 data/cn_screener.json（仅标准库）。

数据来源（全部来自上市公司经审计年报公开汇编接口，零编造）：
  1. data/universe.json：巨潮资讯（CNINFO）全 A 股名单（沪市 SSE / 深市 SZSE / 北交所 BSE）
  2. 东方财富数据中心全市场年报三表公开接口（datacenter-web.eastmoney.com/api/data/v1/get）：
       - 现金流量表（RPT_DMSK_FN_CASHFLOW）：经营现金流净额（NETCASH_OPERATE）、购建固定资产等支付现金（CONSTRUCT_LONG_ASSET）
       - 利润表（RPT_DMSK_FN_INCOME）：营业总收入（TOTAL_OPERATE_INCOME / OPERATE_INCOME）、营业成本（OPERATE_COST）、
         归母净利润（PARENT_NETPROFIT）、扣非归母净利润（DEDUCT_PARENT_NETPROFIT）、营收同比（TOI_RATIO）、行业分类（INDUSTRY_NAME）
       - 资产负债表（RPT_DMSK_FN_BALANCE）：货币资金（MONETARYFUNDS）、总资产（TOTAL_ASSETS）、总负债（TOTAL_LIABILITIES）、
         股东权益（TOTAL_EQUITY）、资产负债率（DEBT_ASSET_RATIO）

覆盖最近两个完整财年（如 2025-12-31 与 2024-12-31），单公司优先采用已披露的最新完整年报，并结合上一年报核验营收同比。
任何网络异常均保留已有有效数据并以非破坏方式退出。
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
from _common import atomic_write_json, http_get_bytes  # noqa: E402

DATA = os.path.join(ROOT, "data")
UNIVERSE_PATH = os.path.join(DATA, "universe.json")
OUT_PATH = os.path.join(DATA, "cn_screener.json")

EM_API = "https://datacenter-web.eastmoney.com/api/data/v1/get"
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)

PAGE_SIZE = 500

REPORT_SPECS = {
    "cashflow": (
        "RPT_DMSK_FN_CASHFLOW",
        "SECURITY_CODE,SECUCODE,REPORT_DATE,NOTICE_DATE,INDUSTRY_NAME,NETCASH_OPERATE,CONSTRUCT_LONG_ASSET",
        "REPORT_DATE",
    ),
    "income": (
        "RPT_DMSK_FN_INCOME",
        "SECURITY_CODE,SECUCODE,REPORT_DATE,NOTICE_DATE,INDUSTRY_NAME,"
        "TOTAL_OPERATE_INCOME,OPERATE_INCOME,OPERATE_COST,PARENT_NETPROFIT,DEDUCT_PARENT_NETPROFIT,TOI_RATIO",
        "REPORT_DATE",
    ),
    "balance": (
        "RPT_DMSK_FN_BALANCE",
        "SECURITY_CODE,SECUCODE,REPORT_DATE,NOTICE_DATE,INDUSTRY_NAME,"
        "MONETARYFUNDS,TOTAL_ASSETS,TOTAL_LIABILITIES,TOTAL_EQUITY,DEBT_ASSET_RATIO",
        "REPORT_DATE",
    ),
    "cpd": (
        "RPT_LICO_FN_CPD",
        "SECURITY_CODE,REPORTDATE,XSMLL",
        "REPORTDATE",
    ),
}

FIELDS = [
    "sym", "code", "ex", "period", "end",
    "ocf", "capex", "fcf",
    "rev", "revPrev", "revYoY",
    "ni", "deductNi", "gp", "gm", "nm",
    "cash", "assets", "liab", "eq", "dta",
    "ind", "noticeDate", "bsEnd",
]

_REQ_LOCK = threading.Lock()
_LAST_REQ_TS = 0.0
_MIN_INTERVAL = 0.12
_ERR_LOCK = threading.Lock()
FETCH_ERRORS = 0


def log(*a):
    print("[cn_screener]", *a, flush=True)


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


def clean_date(v):
    s = str(v or "").strip()
    if len(s) >= 10 and s[4] == "-" and s[7] == "-":
        return s[:10]
    return ""


def _record_error():
    global FETCH_ERRORS
    with _ERR_LOCK:
        FETCH_ERRORS += 1


def fetch_page(report_name, columns, report_date, page_num, date_col="REPORT_DATE", timeout=35):
    global _LAST_REQ_TS
    with _REQ_LOCK:
        now = time.monotonic()
        wait = _MIN_INTERVAL - (now - _LAST_REQ_TS)
        if wait > 0:
            time.sleep(wait)
        _LAST_REQ_TS = time.monotonic()

    params = urllib.parse.urlencode({
        "sortColumns": "SECURITY_CODE",
        "sortTypes": "1",
        "pageSize": str(PAGE_SIZE),
        "pageNumber": str(page_num),
        "reportName": report_name,
        "columns": columns,
        "filter": f"({date_col}='{report_date}')",
    })
    url = f"{EM_API}?{params}"
    try:
        _status, raw = http_get_bytes(
            url,
            headers={
                "User-Agent": UA,
                "Accept": "application/json, text/plain, */*",
                "Accept-Encoding": "gzip, deflate",
                "Referer": "https://data.eastmoney.com/",
            },
            timeout=timeout,
            tries=4,
            backoff=1.8,
            no_retry_codes=(400, 404),
        )
        doc = json.loads(raw.decode("utf-8", errors="replace"))
        if not doc.get("success"):
            # 某些年份尚未公布时接口会返回 success=False, message="返回数据为空"
            msg = str(doc.get("message") or "")
            if "为空" in msg or doc.get("code") == 9201:
                return [], 0
            _record_error()
            log(f"API non-success on {report_name} {report_date} p{page_num}: {msg}")
            return [], 0
        res = doc.get("result") or {}
        return res.get("data") or [], int(res.get("pages") or 0)
    except Exception as e:
        _record_error()
        log(f"ERR on {report_name} {report_date} p{page_num}: {e}")
        return [], 0


def fetch_table_for_date(kind, report_date, valid_codes):
    """拉取某张报表在指定报告期的全市场数据，返回 code6 -> row dict。"""
    report_name, columns, date_col = REPORT_SPECS[kind]
    first_rows, total_pages = fetch_page(report_name, columns, report_date, 1, date_col=date_col)
    if not first_rows or total_pages <= 0:
        return {}

    out = {}

    def ingest(rows):
        for r in rows:
            if not isinstance(r, dict):
                continue
            code = str(r.get("SECURITY_CODE") or "").strip()
            if code not in valid_codes:
                continue
            # 若同一证券存在重复记录，优先保留后出现或已有字段更全的记录
            if code not in out:
                out[code] = r

    ingest(first_rows)

    if total_pages > 1:
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            futs = {
                pool.submit(fetch_page, report_name, columns, report_date, pn, date_col): pn
                for pn in range(2, total_pages + 1)
            }
            for fut in concurrent.futures.as_completed(futs):
                rows, _ = fut.result()
                if rows:
                    ingest(rows)

    log(f"  {report_date} {kind}: {len(out)} A-share codes ({total_pages} pages)")
    return out


def is_financial_industry(ind):
    s = str(ind or "")
    return any(k in s for k in ("银行", "保险", "证券", "多元金融", "信托"))


def build():
    global FETCH_ERRORS
    FETCH_ERRORS = 0

    if not os.path.exists(UNIVERSE_PATH):
        log("Missing universe.json, aborting.")
        return 1

    with open(UNIVERSE_PATH, "r", encoding="utf-8") as f:
        universe = json.load(f)

    # 收集全 A 股名单：universe.json 中 market == "CN"
    # row 格式：[symbol, nameZh, pinyin, exchange, market]
    cn_items = []
    valid_codes = set()
    for row in universe.get("rows", []):
        if not isinstance(row, list) or len(row) < 5 or row[4] != "CN":
            continue
        sym = str(row[0] or "").strip().upper()
        ex = str(row[3] or "").strip().upper()
        code = sym.split(".", 1)[0]
        if len(code) != 6 or not code.isdigit():
            continue
        cn_items.append((sym, code, ex))
        valid_codes.add(code)

    if len(cn_items) < 2000:
        log(f"CN universe too small ({len(cn_items)}), aborting.")
        return 1

    log(f"Loaded {len(cn_items)} A-share tickers from universe.json.")

    cur_year = datetime.now(timezone.utc).year
    # 最近两个完整年度（如 2026 年 -> 2025-12-31, 2024-12-31；年初若新年度披露较少则自动兼容回退前一年）
    target_years = [cur_year - 1, cur_year - 2]
    report_dates = [f"{y}-12-31" for y in target_years]

    tables = {}
    for rd in report_dates:
        tables[rd] = {}
        for kind in ("cashflow", "income", "balance", "cpd"):
            tables[rd][kind] = fetch_table_for_date(kind, rd, valid_codes)

    rd_new, rd_old = report_dates[0], report_dates[1]

    # 如果最新年度三表覆盖极少（例如每年 1-2 月新财年年报刚启动，覆盖不足 500 家），再补抓一年作为同比基期
    new_cov = max(len(tables[rd_new]["cashflow"]), len(tables[rd_new]["income"]))
    rd_older = None
    if new_cov < 500:
        rd_older = f"{cur_year - 3}-12-31"
        log(f"{rd_new} coverage low ({new_cov}), fetching {rd_older} income as YoY baseline.")
        tables[rd_older] = {
            "income": fetch_table_for_date("income", rd_older, valid_codes),
        }

    def pick_rev(inc_row):
        if not inc_row:
            return None
        v = num_or_none(inc_row.get("TOTAL_OPERATE_INCOME"))
        if v is None:
            v = num_or_none(inc_row.get("OPERATE_INCOME"))
        return v

    rows_out = []
    ocf_pos = 0
    ocf_neg = 0
    fcf_pos = 0
    fcf_neg = 0
    fy_counts = {}

    for sym, code, ex in cn_items:
        has_new = (
            code in tables[rd_new]["cashflow"]
            or code in tables[rd_new]["income"]
            or code in tables[rd_new]["balance"]
        )
        has_old = (
            code in tables[rd_old]["cashflow"]
            or code in tables[rd_old]["income"]
            or code in tables[rd_old]["balance"]
        )
        if not has_new and not has_old:
            continue

        rd_use = rd_new if has_new else rd_old
        rd_prev = rd_old if rd_use == rd_new else rd_older

        cf_row = tables[rd_use]["cashflow"].get(code)
        inc_row = tables[rd_use]["income"].get(code)
        bal_row = tables[rd_use]["balance"].get(code)
        cpd_row = tables[rd_use]["cpd"].get(code)
        prev_inc = tables[rd_prev]["income"].get(code) if (rd_prev and rd_prev in tables) else None

        ocf = num_or_none(cf_row.get("NETCASH_OPERATE")) if cf_row else None
        capex_raw = num_or_none(cf_row.get("CONSTRUCT_LONG_ASSET")) if cf_row else None
        capex = abs(capex_raw) if capex_raw is not None else None
        fcf = (ocf - capex) if (ocf is not None and capex is not None) else None

        rev = pick_rev(inc_row)
        op_rev = num_or_none(inc_row.get("OPERATE_INCOME")) if inc_row else None
        rev_prev = pick_rev(prev_inc)
        rev_yoy = None
        if rev is not None and rev_prev is not None and rev_prev > 0:
            rev_yoy = round1((rev - rev_prev) / rev_prev * 100.0)
        elif inc_row:
            toi_ratio = num_or_none(inc_row.get("TOI_RATIO"))
            if toi_ratio is not None and -1000.0 <= toi_ratio <= 10000.0:
                rev_yoy = round1(toi_ratio)

        ni = num_or_none(inc_row.get("PARENT_NETPROFIT")) if inc_row else None
        deduct_ni = num_or_none(inc_row.get("DEDUCT_PARENT_NETPROFIT")) if inc_row else None

        ind = ""
        for src in (inc_row, cf_row, bal_row):
            if src and src.get("INDUSTRY_NAME"):
                ind = str(src["INDUSTRY_NAME"]).strip()
                break

        cost = num_or_none(inc_row.get("OPERATE_COST")) if inc_row else None
        gp = None
        gm = None
        if not is_financial_industry(ind):
            # 优先采用业绩报表标准销售毛利率 XSMLL（以营业收入而非含金融子公司的营业总收入为分母）
            xsmll = num_or_none(cpd_row.get("XSMLL")) if cpd_row else None
            if xsmll is not None and -200.0 <= xsmll <= 100.0:
                gm = round1(xsmll)
            gm_base = op_rev if (op_rev is not None and op_rev > 0) else rev
            if gm_base is not None and cost is not None and gm_base > 0:
                gp = gm_base - cost
                if gm is None:
                    raw_gm = gp / gm_base * 100.0
                    if -200.0 <= raw_gm <= 100.0:
                        gm = round1(raw_gm)

        # 归母净利率（归属于母公司股东净利润 / 营业总收入）
        nm = round1(ni / rev * 100.0) if (ni is not None and rev is not None and rev > 0) else None

        cash = num_or_none(bal_row.get("MONETARYFUNDS")) if bal_row else None
        assets = num_or_none(bal_row.get("TOTAL_ASSETS")) if bal_row else None
        liab = num_or_none(bal_row.get("TOTAL_LIABILITIES")) if bal_row else None
        eq = num_or_none(bal_row.get("TOTAL_EQUITY")) if bal_row else None
        dta = num_or_none(bal_row.get("DEBT_ASSET_RATIO")) if bal_row else None
        if dta is not None:
            dta = round1(dta)
        elif liab is not None and assets is not None and assets > 0:
            dta = round1(liab / assets * 100.0)

        if all(x is None for x in (ocf, rev, ni, cash, assets)):
            continue

        notice_date = ""
        for src in (inc_row, cf_row, bal_row):
            nd = clean_date(src.get("NOTICE_DATE")) if src else ""
            if nd:
                notice_date = nd
                break

        fy_label = "FY" + rd_use[:4]
        bs_end = rd_use if bal_row else ""
        fy_counts[fy_label] = fy_counts.get(fy_label, 0) + 1

        rec = [
            sym, code, ex, fy_label, rd_use,
            round_num(ocf, 0), round_num(capex, 0), round_num(fcf, 0),
            round_num(rev, 0), round_num(rev_prev, 0), rev_yoy,
            round_num(ni, 0), round_num(deduct_ni, 0), round_num(gp, 0), gm, nm,
            round_num(cash, 0), round_num(assets, 0), round_num(liab, 0), round_num(eq, 0), dta,
            ind, notice_date, bs_end,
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

    rows_out.sort(
        key=lambda r: (
            r[5] is not None,
            r[5] if r[5] is not None else -1e30,
            r[8] if r[8] is not None else -1e30,
        ),
        reverse=True,
    )

    periods_used = sorted(fy_counts.keys(), reverse=True)
    payload = {
        "updatedAt": now_iso(),
        "source": "东方财富数据中心全市场 A 股年报三表（源自沪深北交易所上市公司经审计年报）",
        "sourceUrl": "https://data.eastmoney.com/bbsj/",
        "currency": "CNY",
        "periods": periods_used or [f"FY{y}" for y in target_years],
        "universeCnCount": len(cn_items),
        "coveredCount": len(rows_out),
        "ocfPositiveCount": ocf_pos,
        "ocfNegativeCount": ocf_neg,
        "fcfPositiveCount": fcf_pos,
        "fcfNegativeCount": fcf_neg,
        "fields": FIELDS,
        "rows": rows_out,
    }

    # 上游故障/限流保护：避免半残数据覆盖旧索引
    prev_count = 0
    if os.path.exists(OUT_PATH):
        try:
            with open(OUT_PATH, "r", encoding="utf-8") as f:
                prev_count = int(json.load(f).get("coveredCount") or 0)
        except Exception:
            prev_count = 0

    ocf_cov = ocf_pos + ocf_neg
    if (
        len(rows_out) < 1000
        or ocf_cov < 1000
        or (FETCH_ERRORS > 0 and prev_count >= 1000 and len(rows_out) < int(prev_count * 0.7))
    ):
        log(
            f"ABORT overwrite {OUT_PATH}: rows_out={len(rows_out)}, ocf_cov={ocf_cov}, "
            f"prev_count={prev_count}, fetch_errors={FETCH_ERRORS}; keeping existing file."
        )
        return 1

    atomic_write_json(OUT_PATH, payload, separators=(",", ":"))
    sz = os.path.getsize(OUT_PATH)
    log(
        f"Wrote {OUT_PATH} ({sz / 1024:.1f} KB): "
        f"{len(rows_out)} / {len(cn_items)} A-share companies covered | "
        f"OCF+: {ocf_pos}, OCF-: {ocf_neg} | FCF+: {fcf_pos}, FCF-: {fcf_neg} | "
        f"FY breakdown: {json.dumps(fy_counts)}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(build())
