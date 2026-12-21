#!/usr/bin/env python3
"""每日更新 data/stocks.json（GitHub Actions 调用）。

数据源：Yahoo Finance（通过免费、无需 API Key 的 yfinance），新闻在 Yahoo 不可用时回退到 Google News RSS。
原则：
  * 按字段 / 按股票安全合并：任何一次抓取失败或返回空值，都保留 stocks.json 里已有的数据。
  * 人工整理的中文内容（analysis 财报分析、valuation 里的催化因素与备注、已有季度的中文标签）永远不被覆盖。
  * 单只股票出错不影响其他股票；整体异常时不写文件并以非零状态退出。
"""
from __future__ import annotations

import datetime as dt
import json
import math
import os
import re
import sys
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from email.utils import parsedate_to_datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONFIG_PATH = ROOT / "data" / "config.json"
STOCKS_PATH = ROOT / "data" / "stocks.json"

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
def fetch_daily(tk):
    h = tk.history(period="2y", interval="1d", auto_adjust=False)
    if h is None or len(h) == 0:
        return []
    rows = []
    for idx, row in h.iterrows():
        c = num(row.get("Close"))
        if c is None:
            continue
        d = idx.date() if hasattr(idx, "date") else idx
        rows.append({"d": d, "c": c, "o": num(row.get("Open")), "h": num(row.get("High")), "l": num(row.get("Low")), "v": num(row.get("Volume"))})
    rows.sort(key=lambda r: r["d"])
    return rows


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
        out.append([r["d"].isoformat(), round(o, 2), round(max(h, o, r["c"]), 2), round(min(l, o, r["c"]), 2), round(r["c"], 2), int(r.get("v") or 0)])
    return out


def price_fields(daily, info=None):
    """收盘价与日涨跌优先取 Yahoo 报价字段（regularMarketPrice / previousClose），
    避免盘中或个别市场日线收盘价尚未落定的情况；缺失时退回日线。"""
    out = {}
    if len(daily) < 2:
        return out
    info = info or {}
    last, prev = daily[-1], daily[-2]
    q_last = num(info.get("regularMarketPrice")) or num(info.get("currentPrice"))
    q_prev = num(info.get("regularMarketPreviousClose")) or num(info.get("previousClose"))
    if q_last:
        last = dict(last, c=q_last)
    if q_prev:
        prev = dict(prev, c=q_prev)
    out["price"] = round(last["c"], 2)
    out["lastCloseDate"] = last["d"].isoformat()
    out["dayPct"] = r2(pct_change(last["c"], prev["c"]))
    # 近 1 月：约 21 个交易日前
    if len(daily) > 21:
        out["m1Pct"] = r2(pct_change(last["c"], daily[-22]["c"]))
    if len(daily) > 63:
        out["m3Pct"] = r2(pct_change(last["c"], daily[-64]["c"]))
    # 年初至今：上一年度最后一个交易日
    base = [r for r in daily if r["d"].year < last["d"].year]
    if base:
        out["ytdPct"] = r2(pct_change(last["c"], base[-1]["c"]))
    # 52 周区间（按日线高低价）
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


def update_quarters(stock, tk):
    inc = df_rows(getattr(tk, "quarterly_income_stmt", None))
    if not inc:
        return False
    existing = stock.get("quarters") or []
    unit = stock.get("unit") or "十亿美元"
    div = unit_divisor(unit)
    profit_is_operating = "营业利润" == (stock.get("profitCol") or "")
    margin_is_operating = "营业利润率" == (stock.get("marginCol") or "")

    # 给已有季度补上期末日期：以已有最新季度对应 Yahoo 中营收最接近的一期为锚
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
    known_ends = {q.get("end") for q in existing if q.get("end")}
    latest_known = max(known_ends) if known_ends else None

    rev_by_end = {d.isoformat(): pick(v, "Total Revenue", "Operating Revenue") for d, v in inc}
    ends_sorted = [d.isoformat() for d, _ in inc]

    changed = False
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

        target = None
        for q in existing:
            if q.get("end") == iso:
                target = q
                break
        if target is not None:
            # 只补缺失的数值，不改动已整理的标签与展示文本
            if target.get("profit") is None and profit is not None:
                target["profit"] = round(profit / div, 3)
                target["profitLabel"] = fmt_profit_label(target["profit"], unit)
                changed = True
            if target.get("margin") in (None, 0) and margin is not None:
                target["margin"] = margin
                changed = True
            continue
        if existing and (latest_known is None or iso <= latest_known):
            continue  # 不是新季度（或已有季度无法对应日期，保守跳过）
        # 新季度：必须有利润数据才加入，避免 Yahoo 尚未收录完整报表时出现空行
        if profit is None:
            continue
        # 同比：找约一年前的季度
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
            "margin": margin if margin is not None else 0,
        }
        existing.append(newq)
        latest_known = iso
        changed = True
        stock["latestQuarter"] = f"{newq['label']}（截至 {iso}）"
        log(f"    新增季度 {newq['label']}")
    if existing and all(q.get("end") for q in existing):
        existing.sort(key=lambda q: q["end"])
    stock["quarters"] = existing[-4:] if len(existing) > 4 else existing
    return changed


def fcf_ttm_if_complete(tk):
    cf = df_rows(getattr(tk, "quarterly_cashflow", None))
    inc = df_rows(getattr(tk, "quarterly_income_stmt", None))
    if len(cf) < 4 or not inc:
        return None
    if abs((cf[-1][0] - inc[-1][0]).days) > 10:
        return None  # 最新季度现金流尚未收录
    last4 = cf[-4:]
    f = [pick(v, "Free Cash Flow") for _, v in last4]
    if all(x is not None for x in f):
        return sum(f)
    o = [pick(v, "Operating Cash Flow", "Cash Flow From Continuing Operating Activities") for _, v in last4]
    capex = [pick(v, "Capital Expenditure") for _, v in last4]
    if all(x is not None for x in o) and all(x is not None for x in capex):
        return sum(o) + sum(capex)
    return None


# ---------------------------------------------------------------- news
ALIASES = {
    "NVDA": ["nvidia", "nvda", "英伟达"],
    "INTC": ["intel", "intc", "英特尔"],
    "ORCL": ["oracle", "orcl", "甲骨文"],
    "000660.KS": ["hynix", "sk하이닉스", "하이닉스", "海力士", "000660"],
    "TSLA": ["tesla", "tsla", "musk", "特斯拉"],
}


def relevant(item, cfg, info):
    """只保留标题或摘要中提到该公司的新闻，过滤 Yahoo/Google 推送的泛市场文章。"""
    keys = list(ALIASES.get(cfg["ticker"], []))
    keys.append(cfg["ticker"].split(".")[0].lower())
    if cfg.get("name"):
        keys.append(cfg["name"].lower())
    for k in ("shortName", "longName"):
        v = (info or {}).get(k)
        if v:
            keys.append(str(v).split()[0].lower().strip(",."))
    text = ((item.get("title") or "") + " " + (item.get("summary") or "")).lower()
    return any(k and len(k) >= 2 and k in text for k in keys)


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
        date = (c.get("pubDate") or "")[:10]
        if not date and it.get("providerPublishTime"):
            date = dt.datetime.fromtimestamp(it["providerPublishTime"], dt.timezone.utc).date().isoformat()
        src = ((c.get("provider") or {}).get("displayName")) or it.get("publisher") or "Yahoo Finance"
        summ = c.get("summary") or c.get("description") or ""
        items.append({"date": date, "cat": categorize(title), "title": title.strip(),
                      "summary": re.sub(r"\s+", " ", summ).strip()[:180], "source": src, "url": url, "auto": True})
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
        src_el = it.find("source")
        src = (src_el.text or "").strip() if src_el is not None else "Google News"
        if src and title.endswith(" - " + src):
            title = title[: -len(" - " + src)]
        try:
            date = parsedate_to_datetime(it.findtext("pubDate")).date().isoformat()
        except Exception:
            date = ""
        items.append({"date": date, "cat": categorize(title), "title": title, "summary": "",
                      "source": src, "url": (it.findtext("link") or "").strip(), "auto": True})
    return items


def norm_title(t):
    return re.sub(r"\W+", "", (t or "").lower())


def merge_news(stock, fetched):
    old = stock.get("news") or []
    seen_t = {norm_title(n.get("title")) for n in old}
    seen_u = {n.get("url") for n in old if n.get("url")}
    added = []
    for n in sorted(fetched, key=lambda x: x.get("date") or "", reverse=True):
        if not n.get("title") or not n.get("url"):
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
    # 超出上限时优先丢弃最旧的自动抓取条目，保留人工整理的中文情报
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
    """TradingView 代码：优先使用 config.json 中的 tvSymbol；缺失时按 Yahoo 后缀推断。
    例：000660.KS -> KRX:000660；0700.HK -> HKEX:700；无后缀（美股）-> 原代码。
    仅供前端实时行情组件使用，不影响 Yahoo 数据抓取。"""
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
        "price": None, "dayPct": None, "ytdPct": None, "m1Pct": None, "m3Pct": None,
        "hi52": None, "hi52Date": None, "lo52": None, "lo52Date": None, "marketCap": None, "marketCapUsdB": None,
        "lastCloseDate": None, "weekly": [], "latestQuarter": "", "reportDate": "", "unit": "十亿美元" if (cfg.get("currency") or "USD") == "USD" else "万亿韩元",
        "profitCol": "净利润", "marginCol": "毛利率", "quarters": [],
        "analysis": {"highlights": [], "drivers": [], "guide": [], "risks": []},
        "valuation": {"peTtm": None, "peFwd": None, "ocfTtm": "—", "fcfTtm": "—", "cash": "—", "debt": "—",
                      "netCash": "—", "balanceNote": "", "target": "—", "consensus": "—", "nextEarnings": "—",
                      "catalysts": [], "asOf": ""},
        "news": [], "source": "Yahoo Finance（自动更新）",
    }


def set_if(obj, key, value):
    if value is None or value == "":
        return False
    if obj.get(key) == value:
        return False
    obj[key] = value
    return True


def update_one(cfg, stock, fx_usdkrw, yf):
    ticker = cfg["ticker"]
    tk = yf.Ticker(ticker)
    changed = False
    cur = stock.get("currency") or cfg.get("currency") or "USD"

    info = {}
    try:
        info = tk.info or {}
    except Exception as e:
        log(f"    [warn] info 抓取失败: {e}")

    # 价格与历史
    try:
        daily = fetch_daily(tk)
    except Exception as e:
        daily = []
        log(f"    [warn] 行情抓取失败: {e}")
    if daily:
        for k, v in price_fields(daily, info).items():
            changed |= set_if(stock, k, v)
        wk = weekly_from_daily(daily)
        if wk and stock.get("price") is not None:
            wk[-1]["c"] = round(stock["price"], 2)
        if len(wk) >= 10 and wk != stock.get("weekly"):
            stock["weekly"] = wk
            changed = True
        oh = ohlcv_from_daily(daily)
        if len(oh) >= 10 and oh != stock.get("ohlcv"):
            stock["ohlcv"] = oh
            changed = True
    else:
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

    val = stock.setdefault("valuation", {})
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

    # 经营现金流：Yahoo 的 operatingCashflow 为 TTM 口径
    ocf = num(info.get("operatingCashflow"))
    if ocf is not None:
        changed |= set_if(val, "ocfTtm", fmt_money(ocf, fcur))
    # 自由现金流：仅当最近 4 个季度现金流都已收录（最新一期与最新季报同期）时才用季度合计覆盖，
    # 否则保留已有数据（Yahoo 的 freeCashflow 字段口径不稳定）
    try:
        fcf = fcf_ttm_if_complete(tk)
    except Exception as e:
        fcf = None
        log(f"    [warn] 现金流抓取失败: {e}")
    if fcf is not None:
        changed |= set_if(val, "fcfTtm", fmt_money(fcf, fcur))

    tgt = num(info.get("targetMeanPrice"))
    if tgt:
        if fcur and cur and tgt > 0:
            s = f"{tgt / 1e4:,.1f} 万韩元" if cur == "KRW" else f"{tgt:,.2f} 美元"
            changed |= set_if(val, "target", s)
    rec = REC_CN.get(str(info.get("recommendationKey") or "").lower())
    n_an = info.get("numberOfAnalystOpinions")
    if rec:
        changed |= set_if(val, "consensus", f"{rec}（{n_an} 位分析师）" if n_an else rec)

    # 下次财报（仅当 Yahoo 给出的日期在未来时更新）
    try:
        cal = tk.calendar or {}
        eds = cal.get("Earnings Date") or []
        future = [d for d in eds if isinstance(d, dt.date) and d >= dt.date.today() - dt.timedelta(days=1)]
        if future:
            d0 = future[0]
            old = str(val.get("nextEarnings") or "")
            same = (d0.isoformat() in old) or (f"{d0.month} 月 {d0.day} 日" in old) or (f"{d0.month}月{d0.day}日" in old)
            if not same:
                est = "（预计）" if cal.get("Is Earnings Date Estimate") else ""
                changed |= set_if(val, "nextEarnings", f"{d0.isoformat()}{est}，来源 Yahoo Finance，以公司公告为准")
    except Exception as e:
        log(f"    [warn] 财报日历抓取失败: {e}")

    if info:
        today = dt.datetime.now(CN_TZ).date().isoformat()
        val["asOf"] = f"Yahoo Finance 自动更新于 {today}"

    # 季度财报
    try:
        changed |= update_quarters(stock, tk)
    except Exception as e:
        log(f"    [warn] 季度财报更新失败: {e}")

    # 新闻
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
    return changed


def fetch_fx():
    try:
        import yfinance as yf
        h = yf.Ticker("KRW=X").history(period="10d", interval="1d")
        closes = [num(x) for x in h["Close"].tolist()]
        closes = [c for c in closes if c]
        return round(closes[-1], 2) if closes else None
    except Exception as e:
        log(f"[warn] 汇率抓取失败: {e}")
        return None


def dump_stocks(data) -> str:
    """与 json.dumps(indent=2) 相同，但 ohlcv 的每一行 K 线写成一行，避免文件过大。"""
    text = json.dumps(data, ensure_ascii=False, indent=2) + "\n"

    def compact(m):
        rows = re.findall(r"\[([^\[\]]*?)\]", m.group(1), re.S)
        body = ",\n".join("        [" + ", ".join(x.strip() for x in r.split(",")) + "]" for r in rows)
        return '"ohlcv": [\n' + body + "\n      ]"

    return re.sub(r'"ohlcv": \[(.*?)\n      \]', compact, text, flags=re.S)


def main():
    try:
        import yfinance as yf
    except ImportError:
        log("缺少 yfinance，请先 pip install -r requirements.txt")
        return 1

    config = load_json(CONFIG_PATH, {})
    watch = config.get("watchlist") or []
    if not watch:
        log("data/config.json 中没有 watchlist，退出")
        return 1
    data = load_json(STOCKS_PATH, {"schemaVersion": 1, "stocks": []})
    by_ticker = {s.get("ticker"): s for s in data.get("stocks", [])}

    fx = fetch_fx()
    fxr = data.setdefault("fxRates", {})
    if fx:
        fxr["USDKRW"] = fx
        fxr["note"] = "美元兑韩元（Yahoo Finance KRW=X），用于市值统一折算为美元排序"
    fx_usdkrw = num(fxr.get("USDKRW"))

    any_ok = False
    fetched_ok = 0
    last_dates = []
    new_list = []
    for cfg in watch:
        t = cfg.get("ticker")
        if not t:
            continue
        stock = by_ticker.get(t) or blank_stock(cfg)
        # 配置文件是名称/货币的唯一来源
        for k in ("name", "currency"):
            if cfg.get(k):
                stock[k] = cfg[k]
        stock["tvSymbol"] = tv_symbol(cfg)
        log(f"[{t}] 更新中…")
        try:
            if update_one(cfg, stock, fx_usdkrw, yf):
                fetched_ok += 1
            any_ok = True
        except Exception as e:
            log(f"    [error] {t} 更新失败，保留原数据: {e!r}")
        if stock.get("lastCloseDate"):
            last_dates.append(stock["lastCloseDate"])
        new_list.append(stock)

    # 不在 watchlist 中的旧股票从输出中移除（用户通过 config.json 删除即可）
    data["stocks"] = new_list
    if not any_ok:
        log("所有股票都更新失败，不写入文件")
        return 1
    if fetched_ok:
        data["updatedAt"] = dt.datetime.now(CN_TZ).replace(microsecond=0).isoformat()
    else:
        log("没有任何数据被成功刷新，保留原更新时间")
    if last_dates:
        data["asOfClose"] = max(last_dates)
    STOCKS_PATH.write_text(dump_stocks(data), encoding="utf-8")
    log(f"已写入 {STOCKS_PATH.relative_to(ROOT)}（{len(new_list)} 只股票）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
