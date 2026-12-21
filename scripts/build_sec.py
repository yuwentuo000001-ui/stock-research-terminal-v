#!/usr/bin/env python3
"""生成 SEC EDGAR 相关数据文件（仅标准库）：

  data/sec_cik.json   美股代码 -> 10 位 CIK（来自 SEC 官方 company_tickers.json）
  data/sec_xbrl_core.json         默认追踪美股（config.json 中的 NVDA / INTC / ORCL / TSLA）的核心 XBRL 财务科目
  data/sec_xbrl_shards/<key>.json 全部公司的核心 XBRL 财务科目，按代码首字母 A–Z 分片（非 A–Z 开头归入 other.json）
                                  （来自 SEC 官方 companyfacts 批量包；不再生成 5.5 MB 的单体 data/sec_xbrl.json）
  data/sec_filings.json 追踪中的美股最近 SEC 公告快照（浏览器无法直连时的兜底）

为什么需要 sec_xbrl.json：实测 data.sec.gov/submissions 允许浏览器跨域读取（带
Access-Control-Allow-Origin: *），但 data.sec.gov/api/xbrl/* 的响应没有该响应头，
浏览器无法直接读取 XBRL，因此由 GitHub Actions 在服务端下载官方批量包并压缩。

任何下载失败都保留旧文件并以 0 退出，避免 GitHub Actions 失败。
"""
import io
import json
import os
import sys
import time
import urllib.request
import zipfile
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
from sec_xbrl import compact_company  # noqa: E402

DATA = os.path.join(ROOT, "data")
CIK_OUT = os.path.join(DATA, "sec_cik.json")
XBRL_CORE_OUT = os.path.join(DATA, "sec_xbrl_core.json")
XBRL_SHARD_DIR = os.path.join(DATA, "sec_xbrl_shards")
XBRL_LEGACY = os.path.join(DATA, "sec_xbrl.json")   # 旧的单体文件，拆分后删除
SHARD_KEYS = [chr(c) for c in range(ord("A"), ord("Z") + 1)] + ["other"]
FILINGS_OUT = os.path.join(DATA, "sec_filings.json")
CONFIG = os.path.join(DATA, "config.json")

TICKERS_URL = "https://www.sec.gov/files/company_tickers.json"
BULK_URL = "https://www.sec.gov/Archives/edgar/daily-index/xbrl/companyfacts.zip"
SUB_URL = "https://data.sec.gov/submissions/CIK%s.json"

# SEC 要求自动化访问声明身份（名称 + 联系邮箱）；实测带网址括号的 UA 会被 SEC 拒绝
SEC_UA = os.environ.get("SEC_USER_AGENT") or "StockResearchTerminal/1.0 (yuwentuo000001-ui@example.com)"

KEY_FORMS = {"10-K", "10-K/A", "10-Q", "10-Q/A", "8-K", "8-K/A", "20-F", "20-F/A", "6-K", "6-K/A", "40-F", "40-F/A"}


def log(*a):
    print("[sec]", *a, flush=True)


def download(url, timeout=180):
    req = urllib.request.Request(url, headers={"User-Agent": SEC_UA, "Accept-Encoding": "gzip, deflate"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        data = r.read()
        if r.headers.get("Content-Encoding") == "gzip":
            import gzip
            data = gzip.decompress(data)
        return data


def write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path)


def now_iso():
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def variants(t):
    t = t.strip().upper()
    out = [t]
    for a, b in ((".", "-"), ("-", "."), ("/", "-"), ("/", ".")):
        if a in t:
            v = t.replace(a, b)
            if v not in out:
                out.append(v)
    return out


def build_cik():
    try:
        raw = json.loads(download(TICKERS_URL).decode("utf-8"))
    except Exception as e:
        log("company_tickers.json download failed:", e, "-> keep existing sec_cik.json")
        return None
    m = {}
    for v in raw.values():
        t = str(v.get("ticker") or "").strip().upper()
        cik = v.get("cik_str")
        if not t or cik is None:
            continue
        c = "%010d" % int(cik)
        for vt in variants(t):
            m.setdefault(vt, c)
    if len(m) < 1000:
        log("suspiciously few tickers:", len(m), "-> keep existing")
        return None
    out = {"updatedAt": now_iso(), "source": TICKERS_URL, "count": len(m), "map": dict(sorted(m.items()))}
    write_json(CIK_OUT, out)
    log("wrote", CIK_OUT, "mappings=%d size=%.0f KB" % (len(m), os.path.getsize(CIK_OUT) / 1024))
    return out


def load_cik_map():
    try:
        return json.load(open(CIK_OUT, encoding="utf-8")).get("map") or {}
    except Exception:
        return {}


def shard_key(ticker):
    c = str(ticker or "").strip().upper()[:1]
    return c if "A" <= c <= "Z" and c.isascii() else "other"


def is_us_ticker(t):
    return bool(t) and ("." not in t or t.endswith((".A", ".B")))


def core_us_tickers():
    """默认追踪的美股（data/config.json watchlist，排除 SK 海力士等非美股）。"""
    try:
        cfg = json.load(open(CONFIG, encoding="utf-8"))
    except Exception:
        return []
    res = []
    for c in cfg.get("watchlist") or []:
        t = str(c.get("ticker") or "").strip().upper()
        if is_us_ticker(t) and t not in res:
            res.append(t)
    return res


def lookup_cik(cik_map, t):
    for v in variants(t):
        if v in cik_map:
            return cik_map[v]
    return None


def split_xbrl(doc, cik_map):
    """把完整 XBRL 文档 {updatedAt, source, count, fields, ciks} 拆成核心包 + 按代码首字母分片。

    * 核心包：只含默认追踪美股，另附 tickers（代码 -> CIK）方便浏览器不下载 sec_cik.json 也能查到 CIK。
    * 分片：每个 CIK 会写入其所有代码首字母对应的分片（同一 CIK 的不同代码首字母不同时会出现在多个分片，
      保证按任意代码首字母都能找到），同样附带该分片内的 tickers 对照。
    """
    ciks = doc.get("ciks") or {}
    meta = {k: doc[k] for k in ("updatedAt", "source") if k in doc}
    fields = doc.get("fields")

    by_cik = {}
    for t, c in (cik_map or {}).items():
        by_cik.setdefault(c, set()).add(str(t).strip().upper())

    core_t = core_us_tickers()
    core_tickers = {}
    for t in core_t:
        c = lookup_cik(cik_map, t)
        if c:
            for v in variants(t):
                core_tickers[v] = c
    core_ciks = {c: ciks[c] for c in sorted(set(core_tickers.values())) if c in ciks}
    core = dict(meta)
    core["count"] = len(core_ciks)
    if fields is not None:
        core["fields"] = fields
    core["tickers"] = dict(sorted(core_tickers.items()))
    core["coreTickers"] = core_t
    core["ciks"] = core_ciks

    shards = {k: {"ciks": {}, "tickers": {}} for k in SHARD_KEYS}
    for c in ciks:
        keys = {shard_key(t) for t in by_cik.get(c, ())} or {"other"}
        for k in keys:
            shards[k]["ciks"][c] = ciks[c]
    for t, c in (cik_map or {}).items():
        t = str(t).strip().upper()
        shards[shard_key(t)]["tickers"][t] = c
    out = {}
    for k in SHARD_KEYS:
        d = dict(meta)
        d["shard"] = k
        d["count"] = len(shards[k]["ciks"])
        if fields is not None:
            d["fields"] = fields
        d["tickers"] = dict(sorted(shards[k]["tickers"].items()))
        d["ciks"] = dict(sorted(shards[k]["ciks"].items()))
        out[k] = d
    return core, out


def write_xbrl_split(doc, cik_map):
    core, shards = split_xbrl(doc, cik_map)
    os.makedirs(XBRL_SHARD_DIR, exist_ok=True)
    write_json(XBRL_CORE_OUT, core)
    for k, d in shards.items():
        write_json(os.path.join(XBRL_SHARD_DIR, k + ".json"), d)
    # 删除分片目录中不再使用的旧文件
    keep = {k + ".json" for k in shards}
    for f in os.listdir(XBRL_SHARD_DIR):
        if f.endswith(".json") and f not in keep:
            os.remove(os.path.join(XBRL_SHARD_DIR, f))
    if os.path.exists(XBRL_LEGACY):
        os.remove(XBRL_LEGACY)
        log("removed legacy", XBRL_LEGACY)
    total = sum(os.path.getsize(os.path.join(XBRL_SHARD_DIR, k + ".json")) for k in shards)
    log("wrote", XBRL_CORE_OUT, "core=%s size=%.1f KB" % (",".join(core["coreTickers"]), os.path.getsize(XBRL_CORE_OUT) / 1024))
    log("wrote", XBRL_SHARD_DIR, "shards=%d companies=%d total=%.0f KB" % (len(shards), len(doc.get("ciks") or {}), total / 1024))


def load_existing_xbrl():
    """读取现有 XBRL 数据（优先旧单体文件，否则由分片合并），用于 --split-only。"""
    if os.path.exists(XBRL_LEGACY):
        return json.load(open(XBRL_LEGACY, encoding="utf-8"))
    merged, meta = {}, {}
    for k in SHARD_KEYS:
        p = os.path.join(XBRL_SHARD_DIR, k + ".json")
        if not os.path.exists(p):
            continue
        d = json.load(open(p, encoding="utf-8"))
        if not meta:
            meta = {x: d[x] for x in ("updatedAt", "source", "fields") if x in d}
        merged.update(d.get("ciks") or {})
    if not merged:
        return None
    doc = dict(meta)
    doc["count"] = len(merged)
    doc["ciks"] = merged
    return doc


def build_xbrl(cik_map):
    try:
        blob = download(BULK_URL, timeout=900)
        z = zipfile.ZipFile(io.BytesIO(blob))
    except Exception as e:
        log("companyfacts.zip download failed:", e, "-> keep existing sec_xbrl_core.json / sec_xbrl_shards")
        return
    wanted = set(cik_map.values())
    out = {}
    n_err = 0
    for info in z.infolist():
        name = os.path.basename(info.filename)
        if not (name.startswith("CIK") and name.endswith(".json")):
            continue
        cik = name[3:-5]
        if wanted and cik not in wanted:
            continue
        try:
            c = compact_company(json.loads(z.read(info)))
        except Exception:
            n_err += 1
            continue
        if c:
            out[cik] = c
    if len(out) < 500:
        log("too few XBRL companies extracted:", len(out), "-> keep existing")
        return
    doc = {"updatedAt": now_iso(), "source": BULK_URL, "count": len(out),
           "fields": ["end", "start", "revenue", "netIncome", "epsDiluted", "operatingCashFlow", "cash", "form", "filed", "derived"],
           "ciks": out}
    log("XBRL extracted companies=%d errors=%d" % (len(out), n_err))
    write_xbrl_split(doc, cik_map)


def tracked_us():
    try:
        cfg = json.load(open(CONFIG, encoding="utf-8"))
    except Exception:
        return []
    res = []
    for c in cfg.get("watchlist") or []:
        t = str(c.get("ticker") or "").upper()
        if t and "." not in t or t.endswith((".A", ".B")):
            res.append(t)
    return res


def slim_filings(sub, limit=40):
    r = (sub.get("filings") or {}).get("recent") or {}
    rows = []
    n = len(r.get("form") or [])
    for i in range(n):
        form = r["form"][i]
        if form not in KEY_FORMS:
            continue
        rows.append([form, r["filingDate"][i], r["reportDate"][i], r["accessionNumber"][i], r["primaryDocument"][i],
                     r["items"][i] if "items" in r else "", r["primaryDocDescription"][i] if "primaryDocDescription" in r else ""])
        if len(rows) >= limit:
            break
    return rows


def build_filings_snapshot(cik_map):
    snap = {}
    try:
        old = json.load(open(FILINGS_OUT, encoding="utf-8")).get("ciks") or {}
    except Exception:
        old = {}
    for t in tracked_us():
        cik = cik_map.get(t)
        if not cik:
            continue
        try:
            sub = json.loads(download(SUB_URL % cik).decode("utf-8"))
            snap[cik] = {"n": sub.get("name") or "", "f": slim_filings(sub)}
            time.sleep(0.2)
        except Exception as e:
            log("submissions failed for", t, e)
            if cik in old:
                snap[cik] = old[cik]
    if snap:
        write_json(FILINGS_OUT, {"updatedAt": now_iso(), "ciks": snap})
        log("wrote", FILINGS_OUT, "companies=%d size=%.0f KB" % (len(snap), os.path.getsize(FILINGS_OUT) / 1024))
        # 同时写入 data/stocks.json 中对应的追踪美股，作为 stocks.json 内的公告快照
        sp = os.path.join(DATA, "stocks.json")
        try:
            sd = json.load(open(sp, encoding="utf-8"))
            changed = False
            for st in sd.get("stocks") or []:
                cik = cik_map.get(str(st.get("ticker") or "").upper())
                if cik and cik in snap:
                    v = {"cik": cik, "name": snap[cik]["n"], "updatedAt": now_iso(), "filings": snap[cik]["f"][:12]}
                    oldv = st.get("secFilings") or {}
                    if oldv.get("filings") != v["filings"]:
                        st["secFilings"] = v
                        changed = True
            if changed:
                tmp = sp + ".tmp"
                with open(tmp, "w", encoding="utf-8") as f:
                    json.dump(sd, f, ensure_ascii=False, indent=2)
                    f.write("\n")
                os.replace(tmp, sp)
                log("updated secFilings in stocks.json")
        except Exception as e:
            log("stocks.json secFilings skipped:", e)


def main():
    cik = None if "--split-only" in sys.argv else build_cik()
    cik_map = (cik or {}).get("map") or load_cik_map()
    if not cik_map:
        log("no CIK map available; skip")
        return 0
    if "--split-only" in sys.argv:
        # 不联网：把现有已校验的 XBRL 数据拆成核心包 + 分片
        doc = load_existing_xbrl()
        if not doc:
            log("no existing XBRL data to split")
            return 1
        write_xbrl_split(doc, cik_map)
        return 0
    if "--no-xbrl" not in sys.argv:
        build_xbrl(cik_map)
    build_filings_snapshot(cik_map)
    return 0


if __name__ == "__main__":
    sys.exit(main())
