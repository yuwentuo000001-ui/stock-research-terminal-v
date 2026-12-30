#!/usr/bin/env python3
"""构建全美股公司筛选索引 data/us_screener.json（仅标准库）。

数据来源（全部来自美国证监会 SEC EDGAR 官方公开接口，零编造）：
  1. data/universe.json：NASDAQ Trader 全美股证券名单（NASDAQ / NYSE / AMEX）
  2. data/sec_cik.json：SEC 官方 company_tickers.json 映射（代码 -> 10 位 CIK）
  3. SEC EDGAR XBRL Frames API（https://data.sec.gov/api/xbrl/frames/us-gaap/<tag>/USD/<period>.json）
     覆盖最近两个完整日历年度（如 CY2025、CY2024）及各季度末资产负债表快照明细：
       - 经营现金流（OCF）：NetCashProvidedByUsedInOperatingActivities（缺失时回退 ContinuingOperations）
       - 资本开支（CapEx）：PaymentsToAcquirePropertyPlantAndEquipment（统一取绝对值作为现金流出）
       - 营收（Revenue）：Revenues 优先，再回退 RevenueFromContractWithCustomerExcludingAssessedTax / SalesRevenueNet
       - 净利润（Net Income）：NetIncomeLoss / ProfitLoss（严格与 10-K/20-F 申报号 accn 及财年截止日对齐，过滤 DEF 14A 缩放值）
       - 毛利（Gross Profit）：GrossProfit
       - 现金及等价物、总资产、总负债、股东权益：跨季度末快照匹配财年截止日（±15 天），并记录真实 bsEnd
       - 研发费用：ResearchAndDevelopmentExpense
  4. data/sec_xbrl_shards/*.json：对 Frames 未覆盖或需核验 10-K 净利润的 USD 口径美股做补充。

任何网络异常均尽量保留已有有效数据并以非破坏方式退出。
"""
import json
import os
import re
import sys
import time
import urllib.error
from datetime import date, datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
if HERE not in sys.path:
    sys.path.insert(0, HERE)
from _common import atomic_write_json, http_get_bytes, sec_user_agent  # noqa: E402

DATA = os.path.join(ROOT, "data")

UNIVERSE_PATH = os.path.join(DATA, "universe.json")
CIK_PATH = os.path.join(DATA, "sec_cik.json")
SHARD_DIR = os.path.join(DATA, "sec_xbrl_shards")
OUT_PATH = os.path.join(DATA, "us_screener.json")

FRAMES_URL = "https://data.sec.gov/api/xbrl/frames/us-gaap/{tag}/USD/{period}.json"
# [FIX-B3] 统一由 _common.sec_user_agent() 提供合规 SEC UA（优先环境变量 SEC_USER_AGENT）
SEC_UA = sec_user_agent()

# 按优先级排列的官方 US-GAAP 科目（Revenues 总营收排在最前，避免 REIT/银行/保险只取到部分合同收入）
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
        "Revenues",
        "RevenueFromContractWithCustomerExcludingAssessedTax",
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
    "cor": [
        "CostOfRevenue",
        "CostOfGoodsAndServicesSold",
        "CostOfGoodsSold",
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
    "eq_total": [
        "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest",
    ],
}

FIELDS = [
    "sym", "cik", "ex", "period", "end",
    "ocf", "capex", "fcf",
    "rev", "revPrev", "revYoY",
    "ni", "gp", "gm", "nm",
    "cash", "assets", "liab", "eq", "dta",
    "rd", "accn", "loc", "bsEnd",
]

# 排除 ETN、商品/杠杆 ETF 信托、SPAC 权证/单位/优先股/债券，避免误挂发行银行或共用信托财报
NON_OPERATING_SYM_RE = re.compile(r"[\.\-/](W|WS|WT|U|R|P|PR[A-Z]?)$", re.IGNORECASE)
NON_OPERATING_NAME_RE = re.compile(
    r"("
    r"\bETNs?\b|Exchange[\s-]Traded\s+Notes?|\bETFs?\b|\bETVs?\b|Exchange[\s-]Traded\s+Funds?|"
    r"\bProShares\b|\bDirexion\b|\bVelocityShares\b|\biPath\b|\bMicroSectors\b|\bETRACS\b|"
    r"\bTeucrium\b|\bInvesco\s+DB\b|\bSPDR\b|\biShares\b|\bGraniteShares\b|\bWisdomTree\b|"
    r"\bGrayscale\b|\bBitwise\b|\b21Shares\b|"
    r"-\s*Units?\b|\bWarrants?\b|\bRights?\b|"
    r"\bMedium-Term\s+.*Notes?\b|\bSenior\s+Notes?\b|\bSubordinated\s+Notes?\b|\bNotes\s+due\b|\bDebentures?\b|"
    r"\bPreferred\b|\bDepositary\s+Shares?\b|\bDepository\s+Shares?\b"
    r")",
    re.IGNORECASE,
)


def is_non_operating_security(sym, name_en):
    if NON_OPERATING_SYM_RE.search(sym or ""):
        return True
    if name_en and NON_OPERATING_NAME_RE.search(name_en):
        return True
    return False


def log(*a):
    print("[screener]", *a, flush=True)


def now_iso():
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def parse_ymd(s):
    if not s or len(s) < 10:
        return None
    try:
        return date(int(s[0:4]), int(s[5:7]), int(s[8:10]))
    except Exception:
        return None


def days_abs_diff(d1, d2):
    dt1, dt2 = parse_ymd(d1), parse_ymd(d2)
    if dt1 is None or dt2 is None:
        return None
    return abs((dt1 - dt2).days)


def days_signed_diff(d_new, d_old):
    dt1, dt2 = parse_ymd(d_new), parse_ymd(d_old)
    if dt1 is None or dt2 is None:
        return None
    return (dt1 - dt2).days


# [FIX-H10] 统计非 404 的 Frames 拉取失败数，避免上游故障时静默产出残缺索引覆写旧数据
FRAME_ERRORS = 0
_LAST_SEC_REQ_TS = 0.0
_MIN_SEC_INTERVAL = 0.13  # 稳定 <= 7.7 req/s，留出 SEC 10 req/s 安全余量


def fetch_frame(tag, period, timeout=45):
    global FRAME_ERRORS, _LAST_SEC_REQ_TS
    now = time.monotonic()
    wait = _MIN_SEC_INTERVAL - (now - _LAST_SEC_REQ_TS)
    if wait > 0:
        time.sleep(wait)
    _LAST_SEC_REQ_TS = time.monotonic()
    url = FRAMES_URL.format(tag=tag, period=period)
    try:
        _status, raw = http_get_bytes(
            url,
            headers={
                "User-Agent": SEC_UA,
                "Accept-Encoding": "gzip, deflate",
                "Accept": "application/json",
            },
            timeout=timeout,
            tries=3,
            backoff=1.5,
            no_retry_codes=(403, 404),
        )
        obj = json.loads(raw)
        return obj.get("data", [])
    except urllib.error.HTTPError as e:
        if e.code == 404:
            log(f"404 (skip): {tag} {period}")
            return []
        FRAME_ERRORS += 1
        log(f"HTTP {e.code} on {tag} {period}: {e}")
        return []
    except Exception as e:
        FRAME_ERRORS += 1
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


def pick_tag_item(tag_dict, tags, c, ref_end=None, max_days=15):
    for tag in tags:
        it = tag_dict[tag].get(c)
        if not it:
            continue
        if ref_end:
            dd = days_abs_diff(it["end"], ref_end)
            if dd is not None and dd > max_days:
                continue
        return it, tag
    return None, None


def build():
    global FRAME_ERRORS
    FRAME_ERRORS = 0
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
    excluded_non_op = 0
    cik_to_syms = {}
    for row in universe.get("rows", []):
        if len(row) < 5 or row[4] != "US":
            continue
        sym, _zh, en, ex, _mkt = row[0], row[1], row[2], row[3], row[4]
        non_op = is_non_operating_security(sym, en)
        if non_op:
            excluded_non_op += 1
        c = ""
        if not non_op:
            for v in ticker_variants(sym):
                if v in cik_map:
                    c = cik10(cik_map[v])
                    break
        us_items.append((sym, ex, c, non_op))
        if c:
            cik_to_syms.setdefault(c, []).append((sym, ex))

    # 过滤被 >= 4 只基金/信托共同挂靠的共享信托 CIK（正常公司双类股最多 2-3 只）
    shared_trust_ciks = {c for c, syms in cik_to_syms.items() if len(syms) >= 4}
    if shared_trust_ciks:
        log(f"Excluding {len(shared_trust_ciks)} shared trust/fund CIKs (>=4 tickers): {sorted(shared_trust_ciks)}")
        for c in shared_trust_ciks:
            cik_to_syms.pop(c, None)

    log(
        f"Loaded {len(us_items)} US tickers from universe.json "
        f"(excluded {excluded_non_op} ETN/ETF/Warrant/Unit/Preferred/Note securities); "
        f"{len(cik_to_syms)} unique operating CIKs matched."
    )

    now_utc = datetime.now(timezone.utc)
    cur_year = now_utc.year
    cur_q = (now_utc.month - 1) // 3 + 1
    # 覆盖当年及此前三年（如 2026 年 -> CY2026, CY2025, CY2024, CY2023），及时纳入财年截止在 6–11 月的 AAPL/MSFT 等巨头最新 10-K
    years = [cur_year, cur_year - 1, cur_year - 2, cur_year - 3]
    dur_periods = [f"CY{y}" for y in years]
    # 资产负债表跨季度末快照：按当前真实季度截断，避免跨年年初请求尚未发生的未来季度（404）
    inst_periods = []
    for q in range(cur_q, 0, -1):
        inst_periods.append(f"CY{cur_year}Q{q}I")
    for y in (cur_year - 1, cur_year - 2):
        for q in (4, 3, 2, 1):
            inst_periods.append(f"CY{y}Q{q}I")

    # 按 period -> metric -> tag -> cik10 -> {val, end, accn, loc}
    dur_store = {
        p: {m: {t: {} for t in tags} for m, tags in DURATION_TAGS.items()}
        for p in dur_periods
    }
    inst_store = {
        p: {m: {t: {} for t in tags} for m, tags in INSTANT_TAGS.items()}
        for p in inst_periods
    }

    req_count = 0
    for p in dur_periods:
        for metric, tags in DURATION_TAGS.items():
            for tag in tags:
                rows = fetch_frame(tag, p)
                req_count += 1
                target = dur_store[p][metric][tag]
                for r in rows:
                    c = cik10(r.get("cik"))
                    if not c or c not in cik_to_syms:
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
            covered = len({c for t in tags for c in dur_store[p][metric][t]})
            log(f"  {p} {metric}: {covered} US CIKs")

    for p in inst_periods:
        for metric, tags in INSTANT_TAGS.items():
            for tag in tags:
                rows = fetch_frame(tag, p)
                req_count += 1
                target = inst_store[p][metric][tag]
                for r in rows:
                    c = cik10(r.get("cik"))
                    if not c or c not in cik_to_syms:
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

    log(f"Fetched {req_count} SEC EDGAR XBRL frames.")

    # 读取本地 sec_xbrl_shards 作为补充（针对 Frames 未覆盖的 USD 口径主体，及 10-K 净利润兜底）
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

    min_valid_end = f"{cur_year - 3}-01-01"

    def get_shard_for(sym):
        for v in ticker_variants(sym):
            if v in shard_by_sym:
                return shard_by_sym[v]
        return None

    def pick_best_instant(c, ref_end, primary_accns):
        """为公司 c 匹配与财年截止日 ref_end 最接近的资产负债表快照（优先 ±15 天内且同 accn）。"""
        candidates = []
        for ip in inst_periods:
            # 找该快照的代表日期与 accn
            a_it, _ = pick_tag_item(inst_store[ip]["assets"], INSTANT_TAGS["assets"], c)
            c_it, _ = pick_tag_item(inst_store[ip]["cash"], INSTANT_TAGS["cash"], c)
            l_it, _ = pick_tag_item(inst_store[ip]["liab"], INSTANT_TAGS["liab"], c)
            e_it, _ = pick_tag_item(inst_store[ip]["eq"], INSTANT_TAGS["eq"], c)
            rep = a_it or c_it or l_it or e_it
            if not rep:
                continue
            bs_end = rep["end"]
            dd = days_abs_diff(bs_end, ref_end) if ref_end else None
            accn_match = 1 if (primary_accns and rep["accn"] in primary_accns) else 0
            within_15 = 1 if (dd is not None and dd <= 15) else 0
            candidates.append((within_15, accn_match, -(dd if dd is not None else 99999), bs_end, ip))
        if not candidates:
            return None, None, None, None, "", False
        # 优先 within_15 -> accn_match -> 距离最近 -> 日期最新
        candidates.sort(key=lambda x: (x[0], x[1], x[2], x[3]), reverse=True)
        _, _, _, best_end, best_ip = candidates[0]
        cash_it, _ = pick_tag_item(inst_store[best_ip]["cash"], INSTANT_TAGS["cash"], c, ref_end=best_end, max_days=15)
        assets_it, _ = pick_tag_item(inst_store[best_ip]["assets"], INSTANT_TAGS["assets"], c, ref_end=best_end, max_days=15)
        liab_it, _ = pick_tag_item(inst_store[best_ip]["liab"], INSTANT_TAGS["liab"], c, ref_end=best_end, max_days=15)
        eq_it, _ = pick_tag_item(inst_store[best_ip]["eq"], INSTANT_TAGS["eq"], c, ref_end=best_end, max_days=15)
        eq_tot_it, _ = pick_tag_item(inst_store[best_ip]["eq_total"], INSTANT_TAGS["eq_total"], c, ref_end=best_end, max_days=15)
        assets_val = assets_it["val"] if assets_it else None
        liab_val = liab_it["val"] if liab_it else None
        eq_val = eq_it["val"] if eq_it else None
        eq_for_liab = eq_tot_it["val"] if eq_tot_it else eq_val
        liab_derived = False
        if liab_val is None and assets_val is not None and eq_for_liab is not None and assets_val > 0:
            derived = assets_val - eq_for_liab
            if 0 <= derived <= assets_val * 1.5:
                liab_val = derived
                liab_derived = True
        return (
            cash_it["val"] if cash_it else None,
            assets_val,
            liab_val,
            eq_val,
            best_end,
            liab_derived,
        )

    rows_out = []
    ocf_pos = 0
    ocf_neg = 0
    fcf_pos = 0
    fcf_neg = 0
    stats = {
        "ni_profitloss_fallback": 0,
        "ni_shard_fallback": 0,
        "ni_dropped_def14a": 0,
        "capex_abs_fixed": 0,
        "gp_cor_derived": 0,
        "liab_eq_derived": 0,
        "gm_guarded": 0,
        "bs_aligned": 0,
        "bs_diff_date": 0,
        "stale_shard_skipped": 0,
    }

    for sym, ex, c, non_op in us_items:
        if non_op or (c and c in shared_trust_ciks):
            continue

        rec = None
        if c:
            def has_core_dur(p, cik=c):
                for m in ("ocf", "rev", "gp", "capex", "rd"):
                    for t in DURATION_TAGS[m]:
                        if cik in dur_store[p][m][t]:
                            return True
                return False

            def has_rev_dur(p, cik=c):
                for t in DURATION_TAGS["rev"]:
                    if cik in dur_store[p]["rev"][t]:
                        return True
                return False

            p_use = None
            p_prev = None
            for idx_p in range(len(dur_periods) - 1):
                cand_p = dur_periods[idx_p]
                next_p = dur_periods[idx_p + 1]
                if not has_core_dur(cand_p):
                    continue
                # 防止 10-Q 汇报 TTM 经营现金流（如 AMZN 2026Q3 仅报 12 个月 OCF 未报 12 个月营收）覆盖上一年度完整 10-K 年报
                if idx_p == 0 and not has_rev_dur(cand_p) and has_rev_dur(next_p):
                    continue
                p_use = cand_p
                p_prev = next_p
                break

            if p_use is not None:
                # 1) 确定 10-K/20-F 主锚点（ocf > rev > gp > capex > rd，这些科目绝不出现在 DEF 14A）
                ocf_it, _ = pick_tag_item(dur_store[p_use]["ocf"], DURATION_TAGS["ocf"], c)
                rev_it_raw, _ = pick_tag_item(dur_store[p_use]["rev"], DURATION_TAGS["rev"], c)
                gp_it_raw, _ = pick_tag_item(dur_store[p_use]["gp"], DURATION_TAGS["gp"], c)
                capex_it_raw, _ = pick_tag_item(dur_store[p_use]["capex"], DURATION_TAGS["capex"], c)
                rd_it_raw, _ = pick_tag_item(dur_store[p_use]["rd"], DURATION_TAGS["rd"], c)

                anchor = ocf_it or rev_it_raw or gp_it_raw or capex_it_raw or rd_it_raw
                primary_end = anchor["end"] if anchor else ""

                # 2) 按 primary_end ±15 天对齐所有期间科目
                ocf_it, _ = pick_tag_item(dur_store[p_use]["ocf"], DURATION_TAGS["ocf"], c, ref_end=primary_end)
                capex_it, _ = pick_tag_item(dur_store[p_use]["capex"], DURATION_TAGS["capex"], c, ref_end=primary_end)
                gp_it, _ = pick_tag_item(dur_store[p_use]["gp"], DURATION_TAGS["gp"], c, ref_end=primary_end)
                cor_it, _ = pick_tag_item(dur_store[p_use]["cor"], DURATION_TAGS["cor"], c, ref_end=primary_end)
                rd_it, _ = pick_tag_item(dur_store[p_use]["rd"], DURATION_TAGS["rd"], c, ref_end=primary_end)
                rev_it, rev_tag = pick_tag_item(dur_store[p_use]["rev"], DURATION_TAGS["rev"], c, ref_end=primary_end)

                # 若毛利 > 已选营收，尝试寻找更大的同截止日总营收 tag
                if gp_it and rev_it and gp_it["val"] > rev_it["val"]:
                    for t in DURATION_TAGS["rev"]:
                        cand = dur_store[p_use]["rev"][t].get(c)
                        if not cand:
                            continue
                        dd = days_abs_diff(cand["end"], primary_end)
                        if dd is not None and dd <= 15 and cand["val"] >= gp_it["val"]:
                            rev_it, rev_tag = cand, t
                            break

                # 收集已知的 10-K/20-F 申报号 accn（用于严格过滤 DEF 14A 混入的净利润）
                primary_accns = {
                    x["accn"]
                    for x in (ocf_it, rev_it, gp_it, cor_it, capex_it, rd_it)
                    if x and x.get("accn")
                }

                # 3) 归母净利润（ni）：优先 10-K NetIncomeLoss -> 其次本地 shard 同截止日 10-K NetIncomeLoss -> 最后才回退 ProfitLoss（避免含少数股东损益）
                ni = None
                cand_ni = dur_store[p_use]["ni"]["NetIncomeLoss"].get(c)
                if cand_ni:
                    dd = days_abs_diff(cand_ni["end"], primary_end)
                    if (dd is None or dd <= 15) and primary_accns and cand_ni["accn"] in primary_accns:
                        ni = cand_ni["val"]

                if ni is None:
                    sh = get_shard_for(sym)
                    if sh and sh.get("a") and primary_end:
                        for arow in sh["a"]:
                            if not arow or not arow[0] or len(arow) < 4 or arow[3] is None:
                                continue
                            dd = days_abs_diff(str(arow[0]), primary_end)
                            if dd is not None and dd <= 15:
                                ni = arow[3]
                                stats["ni_shard_fallback"] += 1
                                break

                if ni is None:
                    cand_pl = dur_store[p_use]["ni"]["ProfitLoss"].get(c)
                    if cand_pl:
                        dd = days_abs_diff(cand_pl["end"], primary_end)
                        if (dd is None or dd <= 15) and primary_accns and cand_pl["accn"] in primary_accns:
                            ni = cand_pl["val"]
                            stats["ni_profitloss_fallback"] += 1

                if ni is None:
                    if any(c in dur_store[p_use]["ni"][t] for t in DURATION_TAGS["ni"]):
                        stats["ni_dropped_def14a"] += 1

                # 4) 现金流与 CapEx 符号归一化（SAH 等偶发负值资本开支取绝对流出）
                ocf = ocf_it["val"] if ocf_it else None
                capex = capex_it["val"] if capex_it else None
                if capex is not None and capex < 0:
                    capex = abs(capex)
                    stats["capex_abs_fixed"] += 1
                fcf = (ocf - capex) if (ocf is not None and capex is not None) else None

                # 5) 营收同比（强制两年使用完全相同的 XBRL tag，且截止日相距 350–380 天）
                rev = rev_it["val"] if rev_it else None
                rev_prev = None
                rev_yoy = None
                if p_prev and rev_it and rev_tag:
                    prev_it = dur_store[p_prev]["rev"][rev_tag].get(c)
                    if prev_it and prev_it["val"] > 0:
                        sd = days_signed_diff(rev_it["end"], prev_it["end"])
                        if sd is not None and 350 <= sd <= 380:
                            rev_prev = prev_it["val"]
                            rev_yoy = round1((rev - rev_prev) / rev_prev * 100.0)

                gp = gp_it["val"] if gp_it else None
                if gp is None and rev is not None and rev > 0 and cor_it is not None:
                    cor_val = cor_it["val"]
                    if 0 <= cor_val <= rev * 2.0:
                        gp = rev - cor_val
                        stats["gp_cor_derived"] += 1

                gm = None
                if gp is not None and rev is not None and rev > 0:
                    raw_gm = gp / rev * 100.0
                    if -200.0 <= raw_gm <= 100.0:
                        gm = round1(raw_gm)
                    else:
                        stats["gm_guarded"] += 1
                nm = round1(ni / rev * 100.0) if (ni is not None and rev is not None and rev > 0) else None
                rd = rd_it["val"] if rd_it else None

                # 6) 跨季度末匹配资产负债表快照
                cash, assets, liab, eq, bs_end, liab_derived = pick_best_instant(c, primary_end, primary_accns)
                if liab_derived:
                    stats["liab_eq_derived"] += 1
                if bs_end and primary_end:
                    dd_bs = days_abs_diff(bs_end, primary_end)
                    if dd_bs is not None and dd_bs <= 15:
                        stats["bs_aligned"] += 1
                    else:
                        stats["bs_diff_date"] += 1
                dta = round1(liab / assets * 100.0) if (liab is not None and assets is not None and assets > 0) else None

                meta_src = ocf_it or rev_it or gp_it or capex_it or rd_it or {}
                fy_label = ("FY" + primary_end[:4]) if len(primary_end) >= 4 else p_use

                rec = [
                    sym, c, ex, fy_label, primary_end,
                    ocf, capex, fcf,
                    rev, rev_prev, rev_yoy,
                    ni, gp, gm, nm,
                    cash, assets, liab, eq, dta,
                    rd, meta_src.get("accn", ""), meta_src.get("loc", ""), bs_end,
                ]

        # 若 Frames 未覆盖，尝试用本地 sec_xbrl_shards 中的 USD 年报补充（过滤超过 3 年的僵尸财年）
        if rec is None:
            sh = get_shard_for(sym)
            if sh and sh.get("a"):
                ann = sorted([r for r in sh["a"] if r and r[0]], key=lambda r: r[0], reverse=True)
                if ann:
                    latest = ann[0]
                    prev = ann[1] if len(ann) > 1 else None
                    end_d = str(latest[0] or "")
                    if end_d < min_valid_end:
                        stats["stale_shard_skipped"] += 1
                        continue
                    rev = latest[2] if len(latest) > 2 else None
                    ni = latest[3] if len(latest) > 3 else None
                    ocf = latest[5] if len(latest) > 5 else None
                    cash = latest[6] if len(latest) > 6 else None
                    rev_prev = None
                    rev_yoy = None
                    if prev and len(prev) > 2 and prev[2] is not None and prev[2] > 0 and rev is not None:
                        sd = days_signed_diff(end_d, str(prev[0] or ""))
                        if sd is not None and 350 <= sd <= 380:
                            rev_prev = prev[2]
                            rev_yoy = round1((rev - rev_prev) / rev_prev * 100.0)
                    if any(x is not None for x in (ocf, rev, ni, cash)):
                        nm = round1(ni / rev * 100.0) if (ni is not None and rev is not None and rev > 0) else None
                        fy = "FY" + end_d[:4] if len(end_d) >= 4 else "FY"
                        rec = [
                            sym, c, ex, fy, end_d,
                            ocf, None, None,
                            rev, rev_prev, rev_yoy,
                            ni, None, None, nm,
                            cash, None, None, None, None,
                            None, "", "", end_d if cash is not None else "",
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

    # 默认按经营现金流降序排列（空值排在后面）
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

    # [FIX-H10] 上游 SEC Frames 故障/限流保护：同时校验 dur_store、inst_store（资产负债表）与核心科目命中下限
    frames_hit = len({c for p in dur_store.values() for m in p.values() for t in m.values() for c in t})
    inst_hit = len({c for p in inst_store.values() for m in p.values() for t in m.values() for c in t})
    ocf_hit = len({c for p in dur_store.values() for t in (p.get("ocf") or {}).values() for c in t})
    rev_hit = len({c for p in dur_store.values() for t in (p.get("rev") or {}).values() for c in t})
    prev_count = 0
    if os.path.exists(OUT_PATH):
        try:
            with open(OUT_PATH, "r", encoding="utf-8") as f:
                prev_count = int(json.load(f).get("coveredCount") or 0)
        except Exception:
            prev_count = 0
    severe_partial = (inst_hit < 500 or ocf_hit < 500 or rev_hit < 500)
    if frames_hit == 0 or len(rows_out) < 500 or severe_partial or (FRAME_ERRORS > 0 and prev_count >= 500 and len(rows_out) < int(prev_count * 0.7)):
        log(
            f"ABORT overwrite {OUT_PATH}: frames_hit={frames_hit}, inst_hit={inst_hit}, "
            f"ocf_hit={ocf_hit}, rev_hit={rev_hit}, rows_out={len(rows_out)}, "
            f"prev_count={prev_count}, frame_errors={FRAME_ERRORS}; keeping existing file."
        )
        return 1

    atomic_write_json(OUT_PATH, payload, separators=(",", ":"))

    sz = os.path.getsize(OUT_PATH)
    log(
        f"Wrote {OUT_PATH} ({sz/1024:.1f} KB): "
        f"{len(rows_out)} / {len(us_items)} US companies covered | "
        f"OCF+: {ocf_pos}, OCF-: {ocf_neg} | FCF+: {fcf_pos}, FCF-: {fcf_neg}"
    )
    log(f"Quality stats: {json.dumps(stats)}")
    return 0


if __name__ == "__main__":
    sys.exit(build())
