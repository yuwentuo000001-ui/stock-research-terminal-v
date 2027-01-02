#!/usr/bin/env python3
"""生成 SEC EDGAR 相关数据文件（仅标准库）：

  data/sec_cik.json   美股代码 -> 10 位 CIK（来自 SEC 官方 company_tickers.json）
  data/sec_xbrl_core.json         默认追踪美股（config.json 中的 NVDA / INTC / ORCL / TSLA）的核心 XBRL 财务科目
  data/sec_xbrl_shards/<key>.json 全部公司的核心 XBRL 财务科目，按代码首字母 A–Z 分片（非 A–Z 开头归入 other.json）
                                  （来自 SEC 官方 companyfacts 批量包；不再生成 5.5 MB 的单体 data/sec_xbrl.json）
  data/sec_filings.json 追踪中的美股最近 SEC 公告快照（浏览器无法直连时的兜底）

为什么需要预生成 XBRL 分片：实测 data.sec.gov/submissions 允许浏览器跨域读取（带
Access-Control-Allow-Origin: *），但 data.sec.gov/api/xbrl/* 的响应没有该响应头，
浏览器无法直接读取 XBRL，因此由 GitHub Actions 在服务端下载官方批量包并压缩。

任何下载失败都保留旧文件并以 0 退出，避免 GitHub Actions 失败。
"""
import json
import os
import shutil
import sys
import tempfile
import time
import urllib.request
import zipfile
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
if HERE not in sys.path:
    sys.path.insert(0, HERE)
from _common import atomic_write_json, http_get_bytes, read_json, sec_user_agent  # noqa: E402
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

# [FIX-B3] 统一由 _common.sec_user_agent() 提供合规 SEC UA（优先环境变量 SEC_USER_AGENT）
SEC_UA = sec_user_agent()

KEY_FORMS = {"10-K", "10-K/A", "10-Q", "10-Q/A", "8-K", "8-K/A", "20-F", "20-F/A", "6-K", "6-K/A", "40-F", "40-F/A", "10-KT", "10-QT"}


def log(*a):
    print("[sec]", *a, flush=True)


def download(url, timeout=180, tries=3):
    _, data = http_get_bytes(
        url,
        headers={"User-Agent": SEC_UA, "Accept-Encoding": "gzip, deflate"},
        timeout=timeout,
        tries=tries,
        backoff=1.5,
    )
    return data


def head_bulk_meta(url, timeout=20):
    """轻量 HEAD 探针获取 companyfacts.zip 的 ETag / Last-Modified，未变时跳过 ~1.5GB 重复下载。"""
    try:
        req = urllib.request.Request(url, headers={"User-Agent": SEC_UA}, method="HEAD")
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return (
                (r.headers.get("ETag") or "").strip() or None,
                (r.headers.get("Last-Modified") or "").strip() or None,
            )
    except Exception:
        return None, None


def download_to_tempfile(url, timeout=300, suffix=".zip", tries=2):
    """[FIX-B3] 流式分块下载大文件到临时文件，避免将 GB 级 companyfacts.zip 整包读入内存导致 OOM。"""
    last = None
    for i in range(max(1, tries)):
        tmp_path = None
        try:
            req = urllib.request.Request(url, headers={"User-Agent": SEC_UA})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                fd, tmp_path = tempfile.mkstemp(prefix="sec_bulk_", suffix=suffix)
                with os.fdopen(fd, "wb") as f:
                    shutil.copyfileobj(r, f, length=1024 * 1024)
            return tmp_path
        except Exception as e:
            last = e
            if tmp_path and os.path.exists(tmp_path):
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
            if i + 1 < tries:
                time.sleep(2.0 * (i + 1))
    raise last


def write_json(path, obj):
    atomic_write_json(path, obj, separators=(",", ":"))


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
    doc = read_json(CIK_OUT, {})
    return (doc.get("map") if isinstance(doc, dict) else None) or {}


def shard_key(ticker):
    c = str(ticker or "").strip().upper()[:1]
    return c if "A" <= c <= "Z" and c.isascii() else "other"


def is_us_ticker(t):
    return bool(t) and ("." not in t or t.endswith((".A", ".B")))


def core_us_tickers():
    """默认追踪的美股（data/config.json watchlist，排除 SK 海力士等非美股）。"""
    cfg = read_json(CONFIG, {})
    res = []
    for c in (cfg.get("watchlist") if isinstance(cfg, dict) else None) or []:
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
    meta = {k: doc[k] for k in ("updatedAt", "source", "bulkEtag", "bulkLastModified") if k in doc and doc[k]}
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
    # 先写全部 27 个分片，最后落盘 sec_xbrl_core.json，避免中途中断导致 core 已更新 ETag 而部分分片滞留旧数据
    for k, d in shards.items():
        write_json(os.path.join(XBRL_SHARD_DIR, k + ".json"), d)
    # 删除分片目录中不再使用的旧文件
    keep = {k + ".json" for k in shards}
    for f in os.listdir(XBRL_SHARD_DIR):
        if f.endswith(".json") and f not in keep:
            os.remove(os.path.join(XBRL_SHARD_DIR, f))
    write_json(XBRL_CORE_OUT, core)
    if os.path.exists(XBRL_LEGACY):
        os.remove(XBRL_LEGACY)
        log("removed legacy", XBRL_LEGACY)
    total = sum(os.path.getsize(os.path.join(XBRL_SHARD_DIR, k + ".json")) for k in shards)
    log("wrote", XBRL_CORE_OUT, "core=%s size=%.1f KB" % (",".join(core["coreTickers"]), os.path.getsize(XBRL_CORE_OUT) / 1024))
    log("wrote", XBRL_SHARD_DIR, "shards=%d companies=%d total=%.0f KB" % (len(shards), len(doc.get("ciks") or {}), total / 1024))


def load_existing_xbrl():
    """读取现有 XBRL 数据（优先旧单体文件，否则由分片合并），用于 --split-only。"""
    if os.path.exists(XBRL_LEGACY):
        return read_json(XBRL_LEGACY)
    merged, meta = {}, {}
    for k in SHARD_KEYS:
        p = os.path.join(XBRL_SHARD_DIR, k + ".json")
        if not os.path.exists(p):
            continue
        d = read_json(p)
        if not meta:
            meta = {x: d[x] for x in ("updatedAt", "source", "fields") if x in d}
        merged.update(d.get("ciks") or {})
    if not merged:
        return None
    doc = dict(meta)
    doc["count"] = len(merged)
    doc["ciks"] = merged
    return doc


def _xbrl_shards_intact(prev_core=None):
    if not os.path.exists(XBRL_CORE_OUT):
        return False
    if prev_core is None:
        prev_core = read_json(XBRL_CORE_OUT, None)
    if not isinstance(prev_core, dict):
        return False
    core_etag = prev_core.get("bulkEtag")
    core_upd = prev_core.get("updatedAt")
    for k in SHARD_KEYS:
        p = os.path.join(XBRL_SHARD_DIR, k + ".json")
        if not os.path.exists(p):
            return False
        shard = read_json(p, None)
        if not isinstance(shard, dict):
            return False
        if core_etag and shard.get("bulkEtag") != core_etag:
            return False
        if core_upd and shard.get("updatedAt") != core_upd:
            return False
    return True


def build_xbrl(cik_map):
    etag, last_mod = head_bulk_meta(BULK_URL)
    prev_core = read_json(XBRL_CORE_OUT, None) if os.path.exists(XBRL_CORE_OUT) else None
    if (etag or last_mod) and isinstance(prev_core, dict) and _xbrl_shards_intact(prev_core):
        same_etag = bool(etag and prev_core.get("bulkEtag") == etag)
        same_lm = bool(last_mod and prev_core.get("bulkLastModified") == last_mod)
        if same_etag or (not etag and same_lm):
            want_core = core_us_tickers()
            if prev_core.get("coreTickers") != want_core:
                log("companyfacts.zip unchanged, but coreTickers changed (%s -> %s) -> rebuild core from local shards" % (prev_core.get("coreTickers"), want_core))
                doc = load_existing_xbrl()
                if doc:
                    for k in ("bulkEtag", "bulkLastModified"):
                        if prev_core.get(k):
                            doc[k] = prev_core[k]
                    write_xbrl_split(doc, cik_map)
                    return
            else:
                log("companyfacts.zip unchanged (ETag=%s Last-Modified=%s) -> skip 1.5GB download" % (etag, last_mod))
                return
    tmp_zip = None
    try:
        # [FIX-B3] 原先 download(BULK_URL) 把 ~1.5GB zip 全量读进内存 io.BytesIO，易在 CI runner 触发 OOM；改为流式写临时文件并用 with 自动关闭
        tmp_zip = download_to_tempfile(BULK_URL, timeout=300, suffix=".zip")
        wanted = set(cik_map.values())
        out = {}
        n_err = 0
        with zipfile.ZipFile(tmp_zip) as z:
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
    except Exception as e:
        log("companyfacts.zip download/extract failed:", e, "-> keep existing sec_xbrl_core.json / sec_xbrl_shards")
        return
    finally:
        if tmp_zip and os.path.exists(tmp_zip):
            try:
                os.unlink(tmp_zip)
            except OSError:
                pass
    if len(out) < 500:
        log("too few XBRL companies extracted:", len(out), "-> keep existing")
        return
    doc = {"updatedAt": now_iso(), "source": BULK_URL, "count": len(out),
           "fields": ["end", "start", "revenue", "netIncome", "epsDiluted", "operatingCashFlow", "cash", "form", "filed", "derived"],
           "ciks": out}
    if etag:
        doc["bulkEtag"] = etag
    if last_mod:
        doc["bulkLastModified"] = last_mod
    log("XBRL extracted companies=%d errors=%d" % (len(out), n_err))
    write_xbrl_split(doc, cik_map)


def tracked_us():
    # [FIX-B3] 复用 is_us_ticker（原 `t and "." not in t or t.endswith(...)` 存在运算符优先级隐患）
    return core_us_tickers()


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
    fetched_any = False
    old_doc = read_json(FILINGS_OUT, {})
    old = (old_doc.get("ciks") if isinstance(old_doc, dict) else None) or {}
    for t in tracked_us():
        cik = lookup_cik(cik_map, t)
        if not cik:
            continue
        try:
            sub = json.loads(download(SUB_URL % cik).decode("utf-8"))
            snap[cik] = {"n": sub.get("name") or "", "f": slim_filings(sub)}
            fetched_any = True
        except Exception as e:
            log("submissions failed for", t, e)
            if cik in old:
                snap[cik] = old[cik]
        finally:
            time.sleep(0.2)
    # [FIX-B5] 若全部 submissions 均抓取失败且本地已有旧快照，不空刷 updatedAt 避免误导前端
    if not fetched_any and os.path.exists(FILINGS_OUT):
        log("all submissions failed -> keep existing", FILINGS_OUT)
        return
    if snap:
        write_json(FILINGS_OUT, {"updatedAt": now_iso(), "ciks": snap})
        log("wrote", FILINGS_OUT, "companies=%d size=%.0f KB" % (len(snap), os.path.getsize(FILINGS_OUT) / 1024))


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
