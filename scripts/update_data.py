#!/usr/bin/env python3
"""每日更新 data/stocks.json（GitHub Actions 调用）。

数据源（全部公开可溯源）：
  * 行情、日 K 线、估值、分析师预期与新闻：Yahoo Finance（通过 yfinance）；新闻在 Yahoo 不可用时回退至 Google News RSS。
  * 美股财季真实截止日：对齐 data/sec_xbrl_core.json / data/sec_xbrl_shards/（SEC EDGAR 官方 XBRL）。
  * 韩股财报历史明细：SK hynix Newsroom 官方英文新闻稿（由季度更新安全保留）；其后的新季度由 Yahoo Finance quarterly_income_stmt 自动追加并标注来源。

真实性与透明度原则：
  * 不保留无逐条来源链接的静态点评（analysis / catalysts / balanceNote / 估计财报日）。
  * 只采用已收盘的常规交易日日线，确保 price、lastCloseDate 与 ohlcv 最后一根完全一致；绝不把盘中价标为收盘价。
  * 任何抓取失败回退到旧缓存时，明确写入 stale=True、lastError 与 dataAsOf 供前端提示。
"""
from __future__ import annotations

import datetime as dt
import json
import math
import re
import sys
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from email.utils import parsedate_to_datetime
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))
from translate_news import translate_news_item, truncate_clean

ROOT = Path(__file__).resolve().parent.parent
CONFIG_PATH = ROOT / "data" / "config.json"
STOCKS_PATH = ROOT / "data" / "stocks.json"
SEC_XBRL_PATH = ROOT / "data" / "sec_xbrl.json"   # 旧单体文件（已拆分，仅作兼容兜底）
SEC_XBRL_CORE_PATH = ROOT / "data" / "sec_xbrl_core.json"
SEC_XBRL_SHARD_DIR = ROOT / "data" / "sec_xbrl_shards"


def _is_non_us_ticker(ticker: str) -> bool:
    u = str(ticker or "").strip().upper()
    return any(u.endswith(suf) for suf in (".HK", ".SS", ".SZ", ".BJ", ".KS", ".KQ", ".T", ".TW", ".L"))


def load_sec_xbrl_for_tracked(tracked_tickers=None) -> dict:
    """读取追踪美股的 SEC XBRL：优先核心包 data/sec_xbrl_core.json，仅在有缺口时按首字母补读分片；兼容旧单体文件。"""
    doc = load_json(SEC_XBRL_CORE_PATH, None)
    if not isinstance(doc, dict):
        legacy = load_json(SEC_XBRL_PATH, None)
        if isinstance(legacy, dict):
            return legacy
        doc = {}
    ciks = dict(doc.get("ciks") or {})
    if SEC_XBRL_SHARD_DIR.is_dir():
        shard_paths = None
        if tracked_tickers is not None:
            core_tickers = set()
            for tk in (doc.get("tickers") or {}).keys():
                core_tickers.add(str(tk).strip().upper())
            for tk in (doc.get("coreTickers") or []):
                core_tickers.add(str(tk).strip().upper())
            need_keys = set()
            for raw in tracked_tickers:
                u = str(raw or "").strip().upper()
                if not u or _is_non_us_ticker(u):
                    continue
                variants = (u, u.replace(".", "-"), u.replace("-", "."))
                if any(v in core_tickers for v in variants):
                    continue
                ch = u[0]
                need_keys.add(ch if "A" <= ch <= "Z" else "other")
            shard_paths = [SEC_XBRL_SHARD_DIR / f"{k}.json" for k in sorted(need_keys) if (SEC_XBRL_SHARD_DIR / f"{k}.json").is_file()]
        else:
            shard_paths = sorted(SEC_XBRL_SHARD_DIR.glob("*.json"))
        for p in shard_paths:
            d = load_json(p, {})
            for c, v in (d.get("ciks") or {}).items():
                ciks.setdefault(c, v)
    out = dict(doc)
    out["ciks"] = ciks
    return out

CN_TZ = dt.timezone(dt.timedelta(hours=8))
MAX_NEWS = 12
MAX_NEW_NEWS_PER_RUN = 6


def log(*a):
    print(*a, flush=True)


def num(x):
    """Return a finite float or None."""
    try:
        if x is None:
            return None
        v = float(x)
        if math.isnan(v) or math.isinf(v):
            return None
        return v
    except Exception:
        return None


def r2(v, n=2):
    return None if v is None else round(v, n)


def load_json(p: Path, default):
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default
    except Exception as e:
        log(f"[warn] 无法解析 {p.name}: {e}")
        return default


# ---------------------------------------------------------------- formatting
def fmt_money(v, cur):
    """把原始金额格式化成中文单位字符串。"""
    v = num(v)
    if v is None:
        return None
    sign = "−" if v < 0 else ""
    a = abs(v)
    if cur == "KRW":
        if a >= 1e12:
            t = a / 1e12
            return f"{sign}{t:,.1f} 万亿韩元" if t < 100 else f"{sign}{t:,.0f} 万亿韩元"
        return f"{sign}{a / 1e8:,.0f} 亿韩元"
    unit = "美元"
    if a >= 1e12:
        return f"{sign}{a / 1e12:,.2f} 万亿{unit}"
    return f"{sign}{a / 1e8:,.0f} 亿{unit}"


def fmt_mcap(v, cur):
    v = num(v)
    if v is None:
        return None
    if cur == "KRW":
        return f"{v / 1e12:,.2f} 万亿韩元"
    if v >= 1e12:
        return f"{v / 1e12:,.2f} 万亿美元"
    return f"{v / 1e8:,.0f} 亿美元"


REC_CN = {
    "strong_buy": "强烈买入", "buy": "买入", "hold": "持有", "underperform": "跑输大盘",
    "sell": "卖出", "strong_sell": "强烈卖出", "none": None,
}


def pct_change(a, b):
    if a is None or b in (None, 0):
        return None
    return (a / b - 1) * 100


# ---------------------------------------------------------------- prices
def exchange_tz_for(ticker: str, info: dict | None = None) -> ZoneInfo:
    tz_name = (info or {}).get("exchangeTimezoneName")
    if tz_name:
        try:
            return ZoneInfo(str(tz_name))
        except Exception:
            pass
    if ticker.upper().endswith((".KS", ".KQ")):
        return ZoneInfo("Asia/Seoul")
    if ticker.upper().endswith(".HK"):
        return ZoneInfo("Asia/Hong_Kong")
    return ZoneInfo("America/New_York")


def fetch_daily(tk, ticker: str, info: dict | None = None):
    """获取最近 2 年已收盘的常规交易日日线。
    若当前正处于该交易所常规盘中（marketState == REGULAR），自动剔除当日尚未收盘的盘中 K 线，
    避免把盘中价误标为收盘价。"""
    h = tk.history(period="2y", interval="1d", auto_adjust=False)
    if h is None or len(h) == 0:
        return [], "closed"
    rows = []
    for idx, row in h.iterrows():
        c = num(row.get("Close"))
        if c is None:
            continue
        d = idx.date() if hasattr(idx, "date") else idx
        rows.append({
            "d": d, "c": c,
            "o": num(row.get("Open")), "h": num(row.get("High")),
            "l": num(row.get("Low")), "v": num(row.get("Volume")),
        })
    rows.sort(key=lambda r: r["d"])

    market_state = str((info or {}).get("marketState") or "").upper()
    ex_today = dt.datetime.now(exchange_tz_for(ticker, info)).date()
    if market_state == "REGULAR" and len(rows) >= 2 and rows[-1]["d"] == ex_today:
        log(f"    [info] {ticker} 当前处于常规盘中（marketState=REGULAR），剔除未收盘的 {ex_today} 盘中 K 线，使用上一已收盘交易日")
        rows.pop()
    return rows, "closed"


def weekly_from_daily(daily, n=55):
    """每个自然周（周一至周日）最后一个交易日的收盘价。"""
    buckets = {}
    for r in daily:
        key = r["d"].isocalendar()[:2]
        buckets[key] = r  # daily 已按日期升序，最后一个覆盖即周末收盘
    pts = [{"d": r["d"].isoformat(), "c": round(r["c"], 2)} for r in buckets.values()]
    return pts[-n:]


def ohlcv_from_daily(daily, n=280):
    """最近 n 个交易日的日 K 数据 [日期, 开, 高, 低, 收, 成交量]，供前端「交互 K 线」离线/韩股使用。"""
    out = []
    for r in daily[-n:]:
        o = r.get("o") if r.get("o") is not None else r["c"]
        h = r.get("h") if r.get("h") is not None else max(o, r["c"])
        l = r.get("l") if r.get("l") is not None else min(o, r["c"])
        out.append([
            r["d"].isoformat(), round(o, 2),
            round(max(h, o, r["c"]), 2), round(min(l, o, r["c"]), 2),
            round(r["c"], 2), int(r.get("v") or 0),
        ])
    return out


def price_fields(daily, price_status="closed"):
    """严格基于已收盘的 daily 日线计算收盘价、涨跌幅与 52 周区间，
    确保 price、lastCloseDate、weekly[-1] 与 ohlcv[-1] 100% 一致。"""
    out = {}
    if len(daily) < 2:
        return out
    last, prev = daily[-1], daily[-2]
    out["price"] = round(last["c"], 2)
    out["lastCloseDate"] = last["d"].isoformat()
    out["priceStatus"] = price_status
    out["dayPct"] = r2(pct_change(last["c"], prev["c"]))
    if len(daily) > 21:
        out["m1Pct"] = r2(pct_change(last["c"], daily[-22]["c"]))
    if len(daily) > 63:
        out["m3Pct"] = r2(pct_change(last["c"], daily[-64]["c"]))
    base = [r for r in daily if r["d"].year < last["d"].year]
    if base:
        out["ytdPct"] = r2(pct_change(last["c"], base[-1]["c"]))
    start = last["d"] - dt.timedelta(days=365)
    win = [r for r in daily if r["d"] > start]
    highs = [(r["h"] if r["h"] is not None else r["c"], r["d"]) for r in win]
    lows = [(r["l"] if r["l"] is not None else r["c"], r["d"]) for r in win]
    if highs:
        hv, hd = max(highs, key=lambda x: x[0])
        lv, ld = min(lows, key=lambda x: x[0])
        out["hi52"], out["hi52Date"] = round(hv, 2), hd.isoformat()
        out["lo52"], out["lo52Date"] = round(lv, 2), ld.isoformat()
    return out


# ---------------------------------------------------------------- statements
def df_rows(df):
    """quarterly statement -> list of (period_end_date, {row: value}) oldest->newest"""
    res = []
    if df is None or getattr(df, "empty", True):
        return res
    for col in df.columns:
        d = col.date() if hasattr(col, "date") else None
        if d is None:
            continue
        vals = {}
        for r in df.index:
            vals[str(r)] = num(df.at[r, col])
        res.append((d, vals))
    res.sort(key=lambda x: x[0])
    return res


def pick(vals, *names):
    for n in names:
        if n in vals and vals[n] is not None:
            return vals[n]
    return None


def unit_divisor(unit: str) -> float:
    return {"十亿美元": 1e9, "万亿韩元": 1e12, "百万美元": 1e6, "亿美元": 1e8}.get(unit or "", 1e9)


def fmt_profit_label(v, unit):
    if v is None:
        return None
    sign = "-" if v < 0 else ""
    a = abs(v)
    if unit == "万亿韩元":
        return f"{sign}{a:.2f} 万亿"
    return f"{sign}{a * 10:.1f} 亿" if unit == "十亿美元" else f"{sign}{a:.2f}"


def quarter_label_from_date(d: dt.date) -> str:
    q = (d.month - 1) // 3 + 1
    return f"{d.year} Q{q}"


def align_sec_quarter_ends(stock, sec_xbrl_ciks):
    """用 data/sec_xbrl.json 中的真实 SEC 财季截止日（如 NVDA 2026-10-25、INTC 2026-09-26）
    对齐美股 quarters[].end 与 latestQuarter，消除 Yahoo Finance 月末近似日期偏差。"""
    cik = (stock.get("secFilings") or {}).get("cik")
    if not cik or not sec_xbrl_ciks:
        return False
    entry = sec_xbrl_ciks.get(cik)
    if not entry:
        return False
    sec_dates = []
    for kind in ("q", "a"):
        for r in entry.get(kind) or []:
            if r and r[0]:
                try:
                    sec_dates.append(dt.date.fromisoformat(r[0]))
                except Exception:
                    pass
    if not sec_dates:
        return False
    sec_dates = sorted(set(sec_dates))
    changed = False
    for q in stock.get("quarters") or []:
        end_s = q.get("end")
        if not end_s:
            continue
        try:
            qd = dt.date.fromisoformat(end_s)
        except Exception:
            continue
        best = min(sec_dates, key=lambda sd: abs((sd - qd).days))
        if abs((best - qd).days) <= 10 and best.isoformat() != end_s:
            q["end"] = best.isoformat()
            changed = True
    qs = stock.get("quarters") or []
    if qs and qs[-1].get("end"):
        expected = f"{qs[-1]['label']}（截至 {qs[-1]['end']}）"
        if stock.get("latestQuarter") != expected:
            stock["latestQuarter"] = expected
            changed = True
    return changed


def update_quarters(stock, tk, sec_xbrl_ciks=None):
    inc = df_rows(getattr(tk, "quarterly_income_stmt", None))
    changed = False
    if inc:
        existing = stock.get("quarters") or []
        unit = stock.get("unit") or "十亿美元"
        div = unit_divisor(unit)
        profit_is_operating = "营业利润" == (stock.get("profitCol") or "")
        margin_is_operating = "营业利润率" == (stock.get("marginCol") or "")

        if existing and not existing[-1].get("end"):
            last_rev = num(existing[-1].get("revenue"))
            best = None
            for d, vals in inc:
                rev = pick(vals, "Total Revenue", "Operating Revenue")
                if rev is None or last_rev in (None, 0):
                    continue
                diff = abs(rev / div - last_rev) / abs(last_rev)
                if best is None or diff < best[0]:
                    best = (diff, d)
            if best and best[0] < 0.03:
                anchor_idx = [d for d, _ in inc].index(best[1])
                for k in range(len(existing)):
                    j = anchor_idx - (len(existing) - 1 - k)
                    if 0 <= j < len(inc):
                        existing[k]["end"] = inc[j][0].isoformat()
        known_dates = []
        for q in existing:
            if q.get("end"):
                try:
                    known_dates.append(dt.date.fromisoformat(q["end"]))
                except Exception:
                    pass
        latest_known_d = max(known_dates) if known_dates else None

        rev_by_end = {d.isoformat(): pick(v, "Total Revenue", "Operating Revenue") for d, v in inc}
        ends_sorted = [d.isoformat() for d, _ in inc]

        for d, vals in inc:
            iso = d.isoformat()
            rev = pick(vals, "Total Revenue", "Operating Revenue")
            if rev is None:
                continue
            profit = pick(vals, "Operating Income") if profit_is_operating else pick(vals, "Net Income", "Net Income Common Stockholders")
            gp = pick(vals, "Gross Profit")
            op = pick(vals, "Operating Income")
            eps = pick(vals, "Diluted EPS", "Basic EPS")
            base = gp if not margin_is_operating else op
            margin = r2(base / rev * 100, 1) if base is not None and rev else None

            # 匹配已有季度（允许 ±10 天，兼容 SEC 真实财季截止日与 Yahoo 月末日期）
            target = None
            for q in existing:
                if q.get("end"):
                    try:
                        if abs((dt.date.fromisoformat(q["end"]) - d).days) <= 10:
                            target = q
                            break
                    except Exception:
                        pass
            if target is not None:
                if target.get("profit") is None and profit is not None:
                    target["profit"] = round(profit / div, 3)
                    target["profitLabel"] = fmt_profit_label(target["profit"], unit)
                    changed = True
                if target.get("margin") in (None, 0) and margin is not None:
                    target["margin"] = margin
                    changed = True
                continue
            if existing and (latest_known_d is None or d <= latest_known_d + dt.timedelta(days=10)):
                continue
            if profit is None:
                continue
            yoy = "—"
            for e2 in ends_sorted:
                dd = dt.date.fromisoformat(e2)
                if 350 <= (d - dd).days <= 380 and rev_by_end.get(e2):
                    p = (rev / rev_by_end[e2] - 1) * 100
                    yoy = ("+" if p >= 0 else "-") + f"{abs(p):.0f}%"
                    break
            newq = {
                "label": quarter_label_from_date(d),
                "end": iso,
                "revenue": round(rev / div, 3),
                "yoy": yoy,
                "profit": round(profit / div, 3),
                "profitLabel": fmt_profit_label(round(profit / div, 3), unit),
                "eps": (f"{eps:.2f}" if eps is not None else "—"),
                # [FIX-B4] 缺失利润率保留 None，避免写死 0 与真实 0.0% 混淆
                "margin": margin,
            }
            existing.append(newq)
            latest_known_d = d
            changed = True
            stock["latestQuarter"] = f"{newq['label']}（截至 {iso}）"
            log(f"    新增季度 {newq['label']}")
        if existing and all(q.get("end") for q in existing):
            existing.sort(key=lambda q: q["end"])
        stock["quarters"] = existing[-4:] if len(existing) > 4 else existing

    if sec_xbrl_ciks:
        changed |= align_sec_quarter_ends(stock, sec_xbrl_ciks)
    return changed


def _kr_end(q):
    try:
        return dt.date.fromisoformat(q.get("end") or "")
    except Exception:
        return None


def update_kr_quarters(stock, tk):
    """SK 海力士（000660.KS）季度财报：完整保留 prev 中已核实的 SK hynix Newsroom 历史季度（不改写任何字段），
    仅当 Yahoo Finance quarterly_income_stmt 出现比已有最新季度更新、且营收 / 营业利润 / 净利润三项齐全的季度时，
    才按时间顺序追加，并标注 source="Yahoo Finance (000660.KS)"。不做 [-4:] 截断，避免丢失已核实历史季度。"""
    existing = stock.get("quarters") or []
    if not existing:
        return False
    inc = df_rows(getattr(tk, "quarterly_income_stmt", None))
    if not inc:
        return False
    known_dates = [d for d in (_kr_end(q) for q in existing) if d]
    if not known_dates:
        return False
    latest_known_d = max(known_dates)
    known_labels = {q.get("label") for q in existing}
    div = 1e12  # 万亿韩元
    rev_by_end = {d.isoformat(): pick(v, "Total Revenue", "Operating Revenue") for d, v in inc}
    changed = False
    for d, vals in inc:
        if d <= latest_known_d + dt.timedelta(days=10):
            continue
        label = quarter_label_from_date(d)
        if label in known_labels:
            continue
        if any(_kr_end(q) and abs((_kr_end(q) - d).days) <= 10 for q in existing):
            continue
        rev = pick(vals, "Total Revenue", "Operating Revenue")
        op = pick(vals, "Operating Income")
        ni = pick(vals, "Net Income", "Net Income Common Stockholders")
        if rev is None or op is None or ni is None or not rev:
            log(f"    [warn] {label} Yahoo 数据不完整（营收/营业利润/净利润），暂不追加")
            continue
        # 同比：优先用已保留的上年同期季度营收（已核实），否则用 Yahoo 上年同期
        yoy = "—"
        base_rev = None
        for q in existing:
            qd = _kr_end(q)
            if qd and 350 <= (d - qd).days <= 380 and num(q.get("revenue")):
                base_rev = num(q.get("revenue")) * div
                break
        if base_rev is None:
            for e2, rv in rev_by_end.items():
                if rv and 350 <= (d - dt.date.fromisoformat(e2)).days <= 380:
                    base_rev = rv
                    break
        if base_rev:
            p = (rev / base_rev - 1) * 100
            yoy = ("+" if p >= 0 else "-") + f"{abs(p):.0f}%"
        op_t = round(op / div, 3)
        newq = {
            "label": label,
            "end": d.isoformat(),
            "revenue": round(rev / div, 3),
            "yoy": yoy,
            "profit": op_t,
            "profitLabel": fmt_profit_label(op_t, "万亿韩元"),
            "eps": "净利 %.2f 万亿" % (ni / div),
            "margin": r2(op / rev * 100, 1),
            "netIncome": round(ni / div, 3),
            "source": "Yahoo Finance (000660.KS)",
        }
        existing.append(newq)
        known_labels.add(label)
        latest_known_d = d
        changed = True
        log(f"    新增 SK 海力士季度 {label}（Yahoo Finance）")
    if changed:
        existing.sort(key=lambda q: q.get("end") or "")
        stock["quarters"] = existing
        last = existing[-1]
        stock["latestQuarter"] = last["label"]
    return changed


def fcf_ttm_if_complete(tk):
    """返回 (fcf_ttm, latest_cf_date_iso)。仅当最近 4 季现金流完整且与最新利润表同期时返回有效数值。"""
    cf = df_rows(getattr(tk, "quarterly_cashflow", None))
    inc = df_rows(getattr(tk, "quarterly_income_stmt", None))
    latest_cf_iso = cf[-1][0].isoformat() if cf else None
    if len(cf) < 4 or not inc:
        return None, latest_cf_iso
    if abs((cf[-1][0] - inc[-1][0]).days) > 10:
        return None, latest_cf_iso  # 最新季度现金流尚未收录
    last4 = cf[-4:]
    f = [pick(v, "Free Cash Flow") for _, v in last4]
    if all(x is not None for x in f):
        return sum(f), latest_cf_iso
    o = [pick(v, "Operating Cash Flow", "Cash Flow From Continuing Operating Activities") for _, v in last4]
    capex = [pick(v, "Capital Expenditure") for _, v in last4]
    if all(x is not None for x in o) and all(x is not None for x in capex):
        return sum(o) + sum(capex), latest_cf_iso
    return None, latest_cf_iso


# ---------------------------------------------------------------- news
ALIASES = {
    "NVDA": ["nvidia", "nvda", "英伟达"],
    "INTC": ["intel", "intc", "英特尔"],
    "ORCL": ["oracle", "orcl", "甲骨文"],
    "000660.KS": ["sk hynix", "hynix", "sk하이닉스", "하이닉스", "海力士", "000660"],
    "TSLA": ["tesla", "tsla", "特斯拉"],
    "SPCX": ["spacex", "spcx", "space exploration", "starlink", "星链"],
}


def _kw_in_text(kw: str, text: str) -> bool:
    if not kw or not text:
        return False
    # ASCII 关键词使用词边界，避免短代码误匹配其他单词
    if all(ord(ch) < 128 for ch in kw):
        return bool(re.search(r"(?<![a-z0-9])" + re.escape(kw) + r"(?![a-z0-9])", text, re.I))
    return kw in text


def relevant(item, cfg, info):
    """严格相关性过滤：标题中必须明确提及该公司名称或代码，
    防止 Yahoo 推送的泛市场文章或无关标的（如 Sunrun）混入个股资讯。"""
    keys = list(ALIASES.get(cfg["ticker"], []))
    base_tk = cfg["ticker"].split(".")[0].lower()
    if base_tk and base_tk not in keys:
        keys.append(base_tk)
    if cfg.get("name") and cfg["name"].lower() not in keys:
        keys.append(cfg["name"].lower())
    for k in ("shortName", "longName"):
        v = (info or {}).get(k)
        if v:
            first = str(v).split()[0].lower().strip(",.")
            if len(first) >= 4 and first not in keys:
                keys.append(first)
    title = (item.get("title") or "").strip()
    return any(_kw_in_text(k, title) for k in keys if len(k) >= 2)


def valid_url(u: str) -> bool:
    u = str(u or "").strip()
    return u.startswith("https://") or u.startswith("http://")


EARN_KW = ["earnings", "revenue", "quarter", "profit", "guidance", "results", "eps", "forecast", "outlook", "财报", "营收", "业绩"]
MKT_KW = ["stock", "shares", "analyst", "price target", "rating", "upgrade", "downgrade", "market", "rally", "falls", "jumps", "plunge", "soar", "valuation", "buy", "sell", "股价", "目标价", "评级"]


def categorize(title: str) -> str:
    t = (title or "").lower()
    if any(k in t for k in EARN_KW):
        return "财报"
    if any(k in t for k in MKT_KW):
        return "市场"
    return "业务"


def yahoo_news(tk):
    items = []
    raw = tk.news or []
    for it in raw:
        c = it.get("content", it) if isinstance(it, dict) else {}
        title = c.get("title") or it.get("title")
        if not title:
            continue
        url = ((c.get("canonicalUrl") or {}).get("url") or (c.get("clickThroughUrl") or {}).get("url")
               or it.get("link") or "")
        if not valid_url(url):
            continue
        date = (c.get("pubDate") or "")[:10]
        if not date and it.get("providerPublishTime"):
            date = dt.datetime.fromtimestamp(it["providerPublishTime"], dt.timezone.utc).date().isoformat()
        src = ((c.get("provider") or {}).get("displayName")) or it.get("publisher") or "Yahoo Finance"
        summ = c.get("summary") or c.get("description") or ""
        items.append({
            "date": date, "cat": categorize(title), "title": title.strip(),
            "summary": truncate_clean(summ, 240),
            "source": src, "url": url.strip(), "auto": True,
        })
    return items


def google_news(query, lang_kr=False):
    q = urllib.parse.quote(query)
    url = (f"https://news.google.com/rss/search?q={q}&hl=ko&gl=KR&ceid=KR:ko" if lang_kr
           else f"https://news.google.com/rss/search?q={q}&hl=en-US&gl=US&ceid=US:en")
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        root = ET.fromstring(resp.read())
    items = []
    for it in root.iter("item"):
        title = (it.findtext("title") or "").strip()
        link = (it.findtext("link") or "").strip()
        if not title or not valid_url(link):
            continue
        src_el = it.find("source")
        src = (src_el.text or "").strip() if src_el is not None else "Google News"
        if src and title.endswith(" - " + src):
            title = title[: -len(" - " + src)]
        try:
            date = parsedate_to_datetime(it.findtext("pubDate")).date().isoformat()
        except Exception:
            date = ""
        items.append({
            "date": date, "cat": categorize(title), "title": title, "summary": "",
            "source": src, "url": link, "auto": True,
        })
    return items


def norm_title(t):
    return re.sub(r"\W+", "", (t or "").lower())


def sanitize_existing_news(stock, cfg, info):
    """清理缺少来源名或原链的新闻，并重新对自动抓取条目做严格相关性过滤。"""
    old = stock.get("news") or []
    cleaned = []
    for n in old:
        if not (n.get("source") and valid_url(n.get("url")) and n.get("title")):
            continue
        if n.get("auto") and not relevant(n, cfg, info):
            continue
        cleaned.append(n)
    if cleaned != old:
        stock["news"] = cleaned
        return True
    return False


def merge_news(stock, fetched):
    old = stock.get("news") or []
    seen_t = {norm_title(n.get("title")) for n in old}
    seen_u = {n.get("url") for n in old if n.get("url")}
    added = []
    for n in sorted(fetched, key=lambda x: x.get("date") or "", reverse=True):
        if not n.get("title") or not n.get("source") or not valid_url(n.get("url")):
            continue
        if norm_title(n["title"]) in seen_t or n["url"] in seen_u:
            continue
        seen_t.add(norm_title(n["title"]))
        seen_u.add(n["url"])
        added.append(n)
        if len(added) >= MAX_NEW_NEWS_PER_RUN:
            break
    if not added:
        return False
    merged = added + old
    merged.sort(key=lambda n: n.get("date") or "", reverse=True)
    while len(merged) > MAX_NEWS:
        idx = next((i for i in range(len(merged) - 1, -1, -1) if merged[i].get("auto")), len(merged) - 1)
        merged.pop(idx)
    stock["news"] = merged
    return True


# ---------------------------------------------------------------- per ticker
SUFFIX_EXCHANGE = {
    "KS": "KRX", "KQ": "KRX", "HK": "HKEX", "T": "TSE", "TW": "TWSE", "TWO": "TPEX",
    "SS": "SSE", "SZ": "SZSE", "L": "LSE", "DE": "XETR", "PA": "EURONEXT", "TO": "TSX",
}


def tv_symbol(cfg):
    v = str(cfg.get("tvSymbol") or "").strip()
    if v:
        return v
    t = str(cfg.get("ticker") or "").strip().upper()
    if "." in t:
        code, suf = t.rsplit(".", 1)
        ex = SUFFIX_EXCHANGE.get(suf)
        if ex:
            if ex == "HKEX":
                code = code.lstrip("0") or code
            return f"{ex}:{code}"
    return t


def blank_stock(cfg):
    return {
        "ticker": cfg["ticker"], "name": cfg.get("name") or cfg["ticker"], "currency": cfg.get("currency") or "USD",
        "price": None, "priceStatus": "closed", "dayPct": None, "ytdPct": None, "m1Pct": None, "m3Pct": None,
        "hi52": None, "hi52Date": None, "lo52": None, "lo52Date": None, "marketCap": None, "marketCapUsdB": None,
        "lastCloseDate": None, "weekly": [], "latestQuarter": "", "reportDate": "",
        "unit": "十亿美元" if (cfg.get("currency") or "USD") == "USD" else "万亿韩元",
        "profitCol": "净利润", "marginCol": "毛利率", "quarters": [],
        "valuation": {
            "peTtm": None, "peFwd": None, "ocfTtm": "—", "fcfTtm": "—",
            "fcfStale": False, "fcfAsOf": None,
            "cash": "—", "debt": "—", "netCash": "—",
            "target": "—", "consensus": "—",
            "nextEarnings": "官方未公布 / 暂无权威日程", "nextEarningsSource": None,
            "asOf": "",
        },
        "news": [], "source": "", "sources": [], "stale": False, "lastError": None, "dataAsOf": None,
    }


def set_if(obj, key, value):
    if value is None or value == "":
        return False
    if obj.get(key) == value:
        return False
    obj[key] = value
    return True


def build_stock_sources(ticker: str, cik: str | None, now_iso: str, stock: dict | None = None) -> tuple[str, list[dict]]:
    yf_url = f"https://finance.yahoo.com/quote/{urllib.parse.quote(ticker)}"
    is_kr = ticker.upper().endswith((".KS", ".KQ"))
    items = [
        {"type": "行情与日K线", "name": "Yahoo Finance", "url": yf_url, "updatedAt": now_iso},
        {"type": "估值与一致预期", "name": "Yahoo Finance", "url": yf_url, "updatedAt": now_iso},
    ]
    kr_fin = "SK hynix Newsroom"
    if is_kr:
        quarters = (stock or {}).get("quarters") or []
        if any("Yahoo Finance" in str(q.get("source") or "") for q in quarters if isinstance(q, dict)):
            # 有季度由 Yahoo Finance quarterly_income_stmt 自动追加：财报来源同时列出 Newsroom 与 Yahoo Finance
            kr_fin = "SK hynix Newsroom / Yahoo Finance"
        items.append({"type": "季度财报", "name": kr_fin, "url": "https://news.skhynix.com/en/", "updatedAt": now_iso})
    else:
        sec_url = f"https://www.sec.gov/edgar/browse/?CIK={cik}" if cik else "https://www.sec.gov/edgar/searchedgar/companysearch"
        items.append({"type": "财报与财季截止日", "name": "SEC EDGAR XBRL / Yahoo Finance", "url": sec_url, "updatedAt": now_iso})
    items.append({"type": "资讯", "name": "Yahoo Finance", "url": yf_url, "updatedAt": now_iso})
    summary = "行情、估值与资讯：Yahoo Finance；财报：" + (kr_fin if is_kr else "SEC EDGAR XBRL / Yahoo Finance")
    return summary, items


def update_one(cfg, stock, fx_usdkrw, yf, sec_xbrl_ciks, now_iso):
    ticker = cfg["ticker"]
    tk = yf.Ticker(ticker)
    changed = False
    errors = []
    cur = stock.get("currency") or cfg.get("currency") or "USD"

    # 彻底清理无逐条来源的静态人工点评字段
    if "analysis" in stock:
        stock.pop("analysis", None)
        changed = True
    val = stock.setdefault("valuation", {})
    for dead_k in ("catalysts", "balanceNote"):
        if dead_k in val:
            val.pop(dead_k, None)
            changed = True

    info = {}
    try:
        info = _retry_call(lambda: tk.info or {}, tries=2, delay=1.0)
    except Exception as e:
        errors.append(f"Yahoo info 抓取失败: {e}")
        log(f"    [warn] info 抓取失败: {e}")

    # 价格与历史（严格取已收盘常规交易日，确保 price == ohlcv[-1][4]）
    daily = []
    price_status = "closed"
    try:
        daily, price_status = _retry_call(lambda: fetch_daily(tk, ticker, info), tries=2, delay=1.2)
    except Exception as e:
        errors.append(f"Yahoo 行情抓取失败: {e}")
        log(f"    [warn] 行情抓取失败: {e}")
    if daily:
        for k, v in price_fields(daily, price_status).items():
            changed |= set_if(stock, k, v)
        wk = weekly_from_daily(daily)
        if len(wk) >= 10 and wk != stock.get("weekly"):
            stock["weekly"] = wk
            changed = True
        oh = ohlcv_from_daily(daily)
        if len(oh) >= 10 and oh != stock.get("ohlcv"):
            stock["ohlcv"] = oh
            changed = True
    else:
        errors.append("未获取到行情日线，保留历史缓存")
        log("    [warn] 无行情数据，保留原价格")

    # 基本面
    cur = info.get("currency") or cur
    fcur = info.get("financialCurrency") or cur

    mcap = num(info.get("marketCap"))
    if mcap:
        changed |= set_if(stock, "marketCap", fmt_mcap(mcap, cur))
        usd = mcap if cur == "USD" else (mcap / fx_usdkrw if cur == "KRW" and fx_usdkrw else None)
        if usd:
            changed |= set_if(stock, "marketCapUsdB", round(usd / 1e9, 2))

    pe = num(info.get("trailingPE"))
    if pe is not None and pe > 0:
        changed |= set_if(val, "peTtm", round(pe, 2))
    fpe = num(info.get("forwardPE"))
    if fpe is not None and fpe > 0:
        changed |= set_if(val, "peFwd", round(fpe, 2))

    cash, debt = num(info.get("totalCash")), num(info.get("totalDebt"))
    if cash is not None:
        changed |= set_if(val, "cash", fmt_money(cash, fcur))
    if debt is not None:
        changed |= set_if(val, "debt", fmt_money(debt, fcur))
    if cash is not None and debt is not None:
        net = cash - debt
        s = fmt_money(abs(net), fcur)
        changed |= set_if(val, "netCash", ("净现金 " if net >= 0 else "净负债 ") + s)

    ocf = num(info.get("operatingCashflow"))
    if ocf is not None:
        changed |= set_if(val, "ocfTtm", fmt_money(ocf, fcur))

    # 自由现金流（TTM）：不完整时透明标记 fcfStale 与 fcfAsOf
    try:
        fcf, latest_cf_iso = fcf_ttm_if_complete(tk)
    except Exception as e:
        fcf, latest_cf_iso = None, None
        log(f"    [warn] 现金流抓取失败: {e}")
    if fcf is not None:
        changed |= set_if(val, "fcfTtm", fmt_money(fcf, fcur))
        val["fcfStale"] = False
        val["fcfAsOf"] = latest_cf_iso
    else:
        if val.get("fcfTtm") and val.get("fcfTtm") != "—":
            val["fcfStale"] = True
            if latest_cf_iso and not val.get("fcfAsOf"):
                val["fcfAsOf"] = latest_cf_iso
        else:
            val["fcfStale"] = False
            val["fcfAsOf"] = None

    tgt = num(info.get("targetMeanPrice"))
    if tgt and tgt > 0:
        s = f"{tgt / 1e4:,.1f} 万韩元" if cur == "KRW" else f"{tgt:,.2f} 美元"
        changed |= set_if(val, "target", s)
    rec = REC_CN.get(str(info.get("recommendationKey") or "").lower())
    n_an = info.get("numberOfAnalystOpinions")
    if rec:
        changed |= set_if(val, "consensus", f"{rec}（{n_an} 位分析师）" if n_an else rec)

    # 下次财报：只使用 Yahoo Finance 实时抓取的未来日程，绝不保留无来源估计文本
    # [FIX-H10] 区分“接口报错”与“成功返回但官方未公布日程”：抓取异常时保留旧 nextEarnings，避免覆写为暂无日程并误标 changed=True
    next_earn_val = None
    cal_failed = False
    try:
        cal = tk.calendar or {}
        eds = cal.get("Earnings Date") or []
        ex_today = dt.datetime.now(exchange_tz_for(ticker, info)).date()
        cutoff = ex_today - dt.timedelta(days=1)
        future = []
        for d in eds:
            if isinstance(d, dt.datetime):
                d = d.date()
            elif hasattr(d, "date") and callable(d.date):
                try:
                    d = d.date()
                except Exception:
                    continue
            if isinstance(d, dt.date) and d >= cutoff:
                future.append(d)
        if future:
            d0 = future[0]
            est = "（预计）" if cal.get("Is Earnings Date Estimate") else ""
            next_earn_val = f"{d0.isoformat()}{est}"
    except Exception as e:
        cal_failed = True
        log(f"    [warn] 财报日历抓取失败: {e}")
    if next_earn_val:
        changed |= set_if(val, "nextEarnings", next_earn_val)
        val["nextEarningsSource"] = "Yahoo Finance"
    elif not cal_failed:
        if val.get("nextEarnings") != "官方未公布 / 暂无权威日程" or val.get("nextEarningsSource") is not None:
            val["nextEarnings"] = "官方未公布 / 暂无权威日程"
            val["nextEarningsSource"] = None
            changed = True

    if info:
        today_cn = dt.datetime.now(CN_TZ).strftime("%Y-%m-%d %H:%M UTC+8")
        val["asOf"] = f"Yahoo Finance 自动更新于 {today_cn}"

    # 季度财报 + SEC 真实财季截止日对齐
    try:
        if str(ticker).upper() == "000660.KS":
            changed |= update_kr_quarters(stock, tk)
        else:
            changed |= update_quarters(stock, tk, sec_xbrl_ciks)
    except Exception as e:
        log(f"    [warn] 季度财报更新失败: {e}")

    # 新闻清理 + 增量抓取
    changed |= sanitize_existing_news(stock, cfg, info)
    fetched = []
    try:
        fetched = yahoo_news(tk)
    except Exception as e:
        log(f"    [warn] Yahoo 新闻失败: {e}")
    if not fetched:
        try:
            q = f"{cfg.get('nameEn') or info.get('shortName') or ticker} stock"
            fetched = google_news(q)
            log(f"    使用 Google News RSS 回退，得到 {len(fetched)} 条")
        except Exception as e:
            log(f"    [warn] Google News 回退失败: {e}")
    if fetched:
        fetched = [n for n in fetched if relevant(n, cfg, info)]
        changed |= merge_news(stock, fetched)

    # 双源交叉比对翻译未中译的新闻（失败时诚实保留原文，不编造也不阻断行情更新）
    tr_ok = tr_fail = 0
    for item in stock.get("news") or []:
        try:
            if translate_news_item(item, online=True):
                changed = True
                if (item.get("translationMeta") or {}).get("verified"):
                    tr_ok += 1
                elif item.get("translationMeta"):
                    tr_fail += 1
        except Exception as e:
            tr_fail += 1
            log(f"    [warn] 新闻翻译异常（已保留原文）: {e}")
    if tr_ok or tr_fail:
        log(f"    新闻中译完成：通过校验 {tr_ok} 条，保留原文 {tr_fail} 条")

    # 统一更新真实来源元数据与 stale 状态
    cik = (stock.get("secFilings") or {}).get("cik")
    src_summary, src_items = build_stock_sources(ticker, cik, now_iso, stock)
    stock["source"] = src_summary
    stock["sources"] = src_items
    if errors:
        stock["stale"] = True
        stock["lastError"] = "；".join(errors)
        stock["dataAsOf"] = stock.get("lastCloseDate") or dt.datetime.now(CN_TZ).date().isoformat()
    else:
        stock["stale"] = False
        stock["lastError"] = None
        stock["dataAsOf"] = stock.get("lastCloseDate") or dt.datetime.now(CN_TZ).date().isoformat()
    # [FIX-H10] 仅当本次真正拿到行情日线或基本面 info 时才视为更新成功，避免全部接口失败却仍返回 True
    return bool(daily or info) and (changed or not errors)


def _retry_call(fn, tries: int = 3, delay: float = 1.2):
    last = None
    for i in range(tries):
        try:
            return fn()
        except Exception as e:
            last = e
            if i + 1 < tries:
                time.sleep(delay * (i + 1))
    raise last


def fetch_fx():
    """抓取 USD 兑 KRW / HKD / CNY 最近收盘汇率（Yahoo Finance，带重试）。"""
    out = {}
    try:
        import yfinance as yf
    except Exception as e:
        log(f"[warn] 汇率抓取缺少 yfinance: {e}")
        return out
    pairs = [("USDKRW", "KRW=X", 2), ("USDHKD", "HKD=X", 4), ("USDCNY", "CNY=X", 4)]
    for key, sym, dec in pairs:
        try:
            h = _retry_call(lambda s=sym: yf.Ticker(s).history(period="10d", interval="1d"), tries=2, delay=1.0)
            closes = [num(x) for x in h["Close"].tolist()]
            closes = [c for c in closes if c and c > 0]
            if closes:
                out[key] = round(closes[-1], dec)
        except Exception as e:
            log(f"[warn] 汇率 {key} 抓取失败: {e}")
    return out


def dump_stocks(data) -> str:
    """复用 _common.dump_stocks，确保与 build_sec.py 写出的 stocks.json 紧凑格式完全一致。"""
    here = str(Path(__file__).resolve().parent)
    if here not in sys.path:
        sys.path.insert(0, here)
    from _common import dump_stocks as _dump_stocks
    return _dump_stocks(data)


def main():
    try:
        import yfinance as yf
    except ImportError:
        log("缺少 yfinance，请先 pip install -r requirements.txt")
        return 1

    import concurrent.futures

    here = str(Path(__file__).resolve().parent)
    if here not in sys.path:
        sys.path.insert(0, here)
    from _common import atomic_write_text, mark_stale_file

    config = load_json(CONFIG_PATH, {})
    watch = config.get("watchlist") or []
    if not watch:
        log("data/config.json 中没有 watchlist，退出")
        return 1
    data = load_json(STOCKS_PATH, {"schemaVersion": 1, "stocks": []})
    by_ticker = {s.get("ticker"): s for s in data.get("stocks", [])}
    sec_xbrl = load_sec_xbrl_for_tracked([cfg.get("ticker") for cfg in watch if cfg.get("ticker")])
    sec_xbrl_ciks = sec_xbrl.get("ciks") or {}
    sec_filings_doc = load_json(ROOT / "data" / "sec_filings.json", {})
    sec_filings_ciks = (sec_filings_doc.get("ciks") if isinstance(sec_filings_doc, dict) else None) or {}
    sec_filings_ts = (sec_filings_doc.get("updatedAt") if isinstance(sec_filings_doc, dict) else None) or ""
    sec_cik_doc = load_json(ROOT / "data" / "sec_cik.json", {})
    sec_cik_map = (sec_cik_doc.get("map") if isinstance(sec_cik_doc, dict) else None) or {}
    now_iso = dt.datetime.now(CN_TZ).replace(microsecond=0).isoformat()

    fx = fetch_fx()
    fxr = data.setdefault("fxRates", {})
    if fx:
        for k, v in fx.items():
            fxr[k] = v
        fxr["updatedAt"] = now_iso
        fxr["note"] = "美元兑韩元 / 港元 / 人民币（Yahoo Finance KRW=X / HKD=X / CNY=X），用于市值统一折算为美元排序"
    fx_usdkrw = num(fxr.get("USDKRW"))

    valid_cfgs = [cfg for cfg in watch if cfg.get("ticker")]

    def _lookup_cik(tk_str):
        u = str(tk_str or "").strip().upper()
        for v in (u, u.replace(".", "-"), u.replace("-", ".")):
            if v in sec_cik_map:
                return sec_cik_map[v]
        return ""

    def _run_one(cfg):
        t = cfg["ticker"]
        stock = by_ticker.get(t) or blank_stock(cfg)
        for k in ("name", "currency"):
            if cfg.get(k):
                stock[k] = cfg[k]
        stock["tvSymbol"] = tv_symbol(cfg)
        # 在 update_one 之前合并 data/sec_filings.json，确保新增美股首轮即可做 SEC 财季对齐与来源展示
        cik_raw = str(cfg.get("cik") or _lookup_cik(t) or "").strip()
        cik10 = cik_raw.zfill(10) if cik_raw.isdigit() else ""
        if cik10 and cik10 in sec_filings_ciks:
            snap_c = sec_filings_ciks[cik10]
            new_filings = (snap_c.get("f") or [])[:12]
            old_sf = stock.get("secFilings") or {}
            if new_filings and old_sf.get("filings") != new_filings:
                stock["secFilings"] = {
                    "cik": cik10,
                    "name": snap_c.get("n") or old_sf.get("name") or "",
                    "updatedAt": sec_filings_ts or now_iso,
                    "filings": new_filings,
                }
        log(f"[{t}] 更新中…")
        ok = False
        try:
            ok = bool(update_one(cfg, stock, fx_usdkrw, yf, sec_xbrl_ciks, now_iso))
        except Exception as e:
            log(f"    [error] {t} 更新失败，保留原数据: {e!r}")
            stock["stale"] = True
            stock["lastError"] = f"更新异常: {e}"
            stock["dataAsOf"] = stock.get("lastCloseDate") or dt.datetime.now(CN_TZ).date().isoformat()
        return t, stock, ok

    any_ok = False
    fetched_ok = 0
    stale_tickers = []
    last_dates = []
    new_list = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        results = list(pool.map(_run_one, valid_cfgs))
    for t, stock, ok in results:
        if ok:
            fetched_ok += 1
            any_ok = True
        if stock.get("stale"):
            stale_tickers.append(t)
        if stock.get("lastCloseDate"):
            last_dates.append(stock["lastCloseDate"])
        new_list.append(stock)

    data["stocks"] = new_list
    if not any_ok:
        log("所有股票都更新失败，标记现有快照为 stale 并退出")
        if STOCKS_PATH.exists():
            mark_stale_file(
                str(STOCKS_PATH),
                "所有标的本次自动更新失败（数据源异常或限流），当前展示上一次缓存快照",
                serializer=dump_stocks,
            )
        return 1
    if fetched_ok:
        data["updatedAt"] = now_iso
    else:
        log("没有任何数据被成功刷新，保留原更新时间")
    if last_dates:
        data["asOfClose"] = max(last_dates)
    data["stale"] = bool(stale_tickers)
    data["lastError"] = ("部分标的本次自动更新失败：" + "、".join(stale_tickers)) if stale_tickers else None
    data["dataAsOf"] = max(last_dates) if last_dates else dt.datetime.now(CN_TZ).date().isoformat()
    data["sources"] = {
        "quotes": {"name": "Yahoo Finance", "url": "https://finance.yahoo.com/", "updatedAt": now_iso},
        "usFinancials": {"name": "SEC EDGAR XBRL", "url": "https://www.sec.gov/edgar/searchedgar/companysearch", "updatedAt": sec_xbrl.get("updatedAt") or now_iso},
        "krFinancials": {"name": "SK hynix Newsroom", "url": "https://news.skhynix.com/en/", "updatedAt": now_iso},
        "news": {"name": "Yahoo Finance", "url": "https://finance.yahoo.com/", "updatedAt": now_iso},
    }
    # [FIX-H12] 统一使用 _common.atomic_write_text 原子写盘（异常自动清理临时文件）
    atomic_write_text(str(STOCKS_PATH), dump_stocks(data))
    log(f"已写入 {STOCKS_PATH.relative_to(ROOT)}（{len(new_list)} 只股票）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
