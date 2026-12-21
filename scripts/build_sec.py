#!/usr/bin/env python3
"""生成 SEC EDGAR 相关数据文件（仅标准库）：

  data/sec_cik.json   美股代码 -> 10 位 CIK（来自 SEC 官方 company_tickers.json）
  data/sec_xbrl.json  各 CIK 的核心 XBRL 财务科目（来自 SEC 官方 companyfacts 批量包）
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
XBRL_OUT = os.path.join(DATA, "sec_xbrl.json")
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


def build_xbrl(cik_map):
    try:
        blob = download(BULK_URL, timeout=900)
        z = zipfile.ZipFile(io.BytesIO(blob))
    except Exception as e:
        log("companyfacts.zip download failed:", e, "-> keep existing sec_xbrl.json")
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
    write_json(XBRL_OUT, {"updatedAt": now_iso(), "source": BULK_URL, "count": len(out),
                          "fields": ["end", "start", "revenue", "netIncome", "epsDiluted", "operatingCashFlow", "cash", "form", "filed", "derived"],
                          "ciks": out})
    log("wrote", XBRL_OUT, "companies=%d errors=%d size=%.0f KB" % (len(out), n_err, os.path.getsize(XBRL_OUT) / 1024))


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
    cik = build_cik()
    cik_map = (cik or {}).get("map") or load_cik_map()
    if not cik_map:
        log("no CIK map available; skip")
        return 0
    if "--no-xbrl" not in sys.argv:
        build_xbrl(cik_map)
    build_filings_snapshot(cik_map)
    return 0


if __name__ == "__main__":
    sys.exit(main())
