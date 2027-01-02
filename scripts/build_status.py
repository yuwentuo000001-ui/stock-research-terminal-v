#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成轻量数据状态汇总 data/status.json（< 1 KB，纯标准库）。

用途：
  供前端首屏顶栏 checkStaleSources() 一次读取全部模块的 stale 与 updatedAt 状态，
  避免首页打开时为了检查 stale 标记而被迫下载 ~487 KB 的 5 份完整宏观/财报 JSON。
"""
import datetime as dt
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
if HERE not in sys.path:
    sys.path.insert(0, HERE)
from _common import atomic_write_json, read_json  # noqa: E402

DATA = os.path.join(ROOT, "data")
OUT = os.path.join(DATA, "status.json")

SOURCES = [
    ("stocks", "data/stocks.json", "行情", True),
    ("cpi", "data/cpi.json", "CPI", True),
    ("fomc", "data/fomc.json", "FOMC", True),
    ("nfp", "data/nfp.json", "非农", True),
    ("pce", "data/pce.json", "PCE", True),
    ("earnings_archive", "data/earnings_archive.json", "财报档案", True),
    ("us_screener", "data/us_screener.json", "美股筛选", False),
    ("cn_screener", "data/cn_screener.json", "A股筛选", False),
    ("hk_screener", "data/hk_screener.json", "港股筛选", False),
    ("universe", "data/universe.json", "搜索名单", False),
    ("sec_filings", "data/sec_filings.json", "SEC 公告快照", False),
]


def build_status():
    sources = {}
    stale_names = []
    for key, rel_path, label, check_stale in SOURCES:
        full = os.path.join(ROOT, rel_path)
        if not os.path.exists(full):
            sources[key] = {"name": label, "exists": False, "stale": bool(check_stale), "updatedAt": None}
            if check_stale:
                stale_names.append(label)
            continue
        doc = read_json(full, None)
        if not isinstance(doc, dict):
            sources[key] = {"name": label, "exists": True, "stale": True, "updatedAt": None}
            if check_stale:
                stale_names.append(label)
            continue
        is_stale = doc.get("stale") is True
        if key == "stocks" and not is_stale:
            is_stale = any(isinstance(x, dict) and x.get("stale") is True for x in (doc.get("stocks") or []))
        entry = {
            "name": label,
            "exists": True,
            "stale": bool(is_stale),
            "updatedAt": doc.get("updatedAt"),
        }
        if doc.get("dataAsOf"):
            entry["dataAsOf"] = doc.get("dataAsOf")
        sources[key] = entry
        if check_stale and is_stale:
            stale_names.append(label)

    now_iso = dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    return {
        "updatedAt": now_iso,
        "staleNames": stale_names,
        "sources": sources,
    }


def has_meaningful_change(prev, cur):
    if not isinstance(prev, dict):
        return True
    return prev.get("staleNames") != cur.get("staleNames") or prev.get("sources") != cur.get("sources")


def main():
    doc = build_status()
    prev = read_json(OUT, None) if os.path.exists(OUT) else None
    if not has_meaningful_change(prev, doc):
        print("[status] unchanged -> skip rewriting %s (stale=%s)" % (OUT, doc["staleNames"] or "none"))
        return 0
    atomic_write_json(OUT, doc, separators=(",", ":"))
    print("[status] wrote %s (size=%d B, stale=%s)" % (OUT, os.path.getsize(OUT), doc["staleNames"] or "none"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
