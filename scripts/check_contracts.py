#!/usr/bin/env python3
"""跨文件数据与静态资源契约校验脚本。

用法：
  python3 scripts/check_contracts.py             # 全量校验（数据契约 + 前端版本一致性 + 语法检查）
  python3 scripts/check_contracts.py --data-only # 仅校验数据文件与数据契约（供定时数据更新 CI 调用）
"""
import glob
import json
import os
import py_compile
import re
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
SHARD_KEYS = [chr(c) for c in range(ord("A"), ord("Z") + 1)] + ["other"]


def load_json(rel_path):
    p = os.path.join(ROOT, rel_path)
    with open(p, encoding="utf-8") as f:
        return json.load(f)


def check_data_contracts(errors):
    # 1. 禁止 data/ 下存在异常中断残留的 *.tmp.* 文件
    leaked = []
    for dirpath, _dirnames, filenames in os.walk(DATA):
        for fn in filenames:
            if ".tmp." in fn:
                leaked.append(os.path.relpath(os.path.join(dirpath, fn), ROOT))
    if leaked:
        errors.append("发现残留临时文件: " + ", ".join(sorted(leaked)))

    # 2. 校验全部 JSON 文件语法合法
    required = ["data/config.json", "data/stocks.json"]
    optional = [
        "data/universe.json", "data/status.json", "data/sec_cik.json",
        "data/sec_xbrl_core.json", "data/sec_filings.json",
        "data/earnings_archive.json", "data/us_screener.json", "data/cn_screener.json", "data/hk_screener.json",
        "data/fomc.json", "data/nfp.json", "data/cpi.json", "data/pce.json",
    ] + sorted(os.path.relpath(p, ROOT) for p in glob.glob(os.path.join(DATA, "sec_xbrl_shards", "*.json")))

    loaded = {}
    for rel in required:
        p = os.path.join(ROOT, rel)
        if not os.path.isfile(p):
            errors.append(f"缺少必需数据文件: {rel}")
            continue
        try:
            loaded[rel] = load_json(rel)
        except (OSError, json.JSONDecodeError) as e:
            errors.append(f"JSON 解析失败 {rel}: {e}")

    for rel in optional:
        p = os.path.join(ROOT, rel)
        if not os.path.isfile(p):
            continue
        try:
            loaded[rel] = load_json(rel)
        except (OSError, json.JSONDecodeError) as e:
            errors.append(f"JSON 解析失败 {rel}: {e}")

    cfg = loaded.get("data/config.json")
    stocks_doc = loaded.get("data/stocks.json")
    if not isinstance(cfg, dict) or not isinstance(stocks_doc, dict):
        return len(loaded)

    wl = [w for w in (cfg.get("watchlist") or []) if isinstance(w, dict) and w.get("ticker")]
    cfg_tickers = [str(w["ticker"]).strip() for w in wl]
    cfg_us = [t for t in cfg_tickers if not re.search(r"\.(KS|KQ|HK|SS|SZ|BJ|T|TW|L)$", t, re.IGNORECASE)]

    # 3. config.json 追踪股必须全部存在于 stocks.json
    stock_tickers = {s.get("ticker") for s in (stocks_doc.get("stocks") or []) if isinstance(s, dict)}
    missing_stocks = [t for t in cfg_tickers if t not in stock_tickers]
    if missing_stocks:
        errors.append(f"stocks.json 缺少 config.json 中的追踪股: {missing_stocks}")

    # 4. sec_xbrl_core.json 与 27 个分片必须完整且元信息一致
    core = loaded.get("data/sec_xbrl_core.json")
    if isinstance(core, dict):
        core_tickers = set(core.get("coreTickers") or [])
        missing_core = [t for t in cfg_us if t not in core_tickers]
        if missing_core:
            errors.append(f"sec_xbrl_core.json coreTickers 缺少追踪美股: {missing_core}")
        core_etag = core.get("bulkEtag")
        core_upd = core.get("updatedAt")
        for k in SHARD_KEYS:
            rel = f"data/sec_xbrl_shards/{k}.json"
            shard = loaded.get(rel)
            if not isinstance(shard, dict):
                errors.append(f"缺少 XBRL 分片文件: {rel}")
                continue
            if core_etag and shard.get("bulkEtag") != core_etag:
                errors.append(f"{rel} bulkEtag 与 sec_xbrl_core.json 不一致")
            if core_upd and shard.get("updatedAt") != core_upd:
                errors.append(f"{rel} updatedAt 与 sec_xbrl_core.json 不一致")

    # 5. earnings_archive.json 必须覆盖 config.json 全部追踪股
    archive = loaded.get("data/earnings_archive.json")
    if isinstance(archive, dict):
        arch_syms = {c.get("symbol") for c in (archive.get("companies") or []) if isinstance(c, dict)}
        missing_arch = [t for t in cfg_tickers if t not in arch_syms]
        if missing_arch:
            errors.append(f"earnings_archive.json 缺少 config.json 中的追踪股: {missing_arch}")

    # 6. 宏观发布日程业务红线：禁止周末发布日、PCE releaseDatesCheck 失配或跨年参考月错位
    import datetime as _dt
    for rel in ("data/pce.json", "data/cpi.json", "data/nfp.json"):
        mdoc = loaded.get(rel)
        if not isinstance(mdoc, dict):
            continue
        if rel == "data/pce.json":
            rdc = mdoc.get("releaseDatesCheck")
            if isinstance(rdc, dict) and rdc.get("ok") is False:
                errors.append(f"data/pce.json releaseDatesCheck 校验失败: {rdc.get('note') or '日期不一致'}")
        for r in (mdoc.get("releases") or []):
            if not isinstance(r, dict) or not r.get("releaseDate"):
                continue
            ds = str(r["releaseDate"])
            try:
                d = _dt.date.fromisoformat(ds)
            except ValueError:
                errors.append(f"{rel} 存在非法发布日期: {ds}")
                continue
            if d.weekday() >= 5:
                errors.append(f"{rel} 存在周末发布日（疑似跨年年份偏移）: {r.get('id') or ds} ({ds})")
            if rel == "data/pce.json":
                ref_years = [int(m["year"]) for m in (r.get("refMonths") or []) if isinstance(m, dict) and m.get("year")]
                if ref_years and (d.year - max(ref_years) > 1 or min(ref_years) > d.year):
                    errors.append(f"data/pce.json 参考月份与发布年份跨年错位: {r.get('id') or ds} release={ds} refs={ref_years}")

    return len(loaded)


def check_static_contracts(errors):
    index_path = os.path.join(ROOT, "index.html")
    sw_path = os.path.join(ROOT, "sw.js")
    with open(index_path, encoding="utf-8") as f:
        html = f.read()
    with open(sw_path, encoding="utf-8") as f:
        sw = f.read()

    # 1. index.html 与 sw.js 版本号和资源列表一致
    m_sw_ver = re.search(r'const\s+ASSET_VER\s*=\s*"([^"]+)"', sw)
    if not m_sw_ver:
        errors.append("sw.js 缺少 ASSET_VER 常量")
        sw_ver = None
    else:
        sw_ver = m_sw_ver.group(1)

    html_assets = re.findall(r'(?:src|href)="([^"?#]+)\?v=([^"]+)"', html)
    if not html_assets:
        errors.append("index.html 未找到带 ?v= 的本地静态资源")
    for asset, ver in html_assets:
        if not os.path.isfile(os.path.join(ROOT, asset)):
            errors.append(f"index.html 引用了不存在的文件: {asset}")
        if sw_ver and ver != sw_ver:
            errors.append(f"index.html 资源版本不一致: {asset}?v={ver} != sw.js ASSET_VER={sw_ver}")
        expected_entry = f'"./{asset}?v=" + ASSET_VER'
        if expected_entry not in sw:
            errors.append(f"sw.js SHELL_URLS 缺少 index.html 引用的资源: {asset}")

    # 2. today.js、scripts/build_sec.py 与 sec.js 的 SEC 表单白名单一致
    with open(os.path.join(ROOT, "sec.js"), encoding="utf-8") as f:
        sec_js = f.read()
    with open(os.path.join(ROOT, "today.js"), encoding="utf-8") as f:
        today_js = f.read()
    with open(os.path.join(ROOT, "scripts", "build_sec.py"), encoding="utf-8") as f:
        build_sec_py = f.read()
    m_sec = re.search(r"var\s+KEY_FORMS\s*=\s*\{([^}]+)\}", sec_js)
    m_today = re.search(r"var\s+SEC_KEY_FORMS\s*=\s*\{([^}]+)\}", today_js)
    m_py = re.search(r"KEY_FORMS\s*=\s*\{([^}]+)\}", build_sec_py)
    if m_sec and m_today:
        sec_forms = set(re.findall(r'"([^"]+)"\s*:', m_sec.group(1)))
        today_forms = set(re.findall(r'"([^"]+)"\s*:', m_today.group(1)))
        missing_forms = sorted(sec_forms - today_forms)
        if missing_forms:
            errors.append(f"today.js SEC_KEY_FORMS 缺少 sec.js KEY_FORMS 中的表单: {missing_forms}")
        if m_py:
            py_forms = set(re.findall(r'"([^"]+)"', m_py.group(1)))
            missing_py = sorted(sec_forms - py_forms)
            if missing_py:
                errors.append(f"scripts/build_sec.py KEY_FORMS 缺少 sec.js KEY_FORMS 中的表单: {missing_py}")

    # 3. Python 语法编译检查
    for py_file in sorted(glob.glob(os.path.join(ROOT, "scripts", "*.py"))):
        try:
            py_compile.compile(py_file, doraise=True)
        except py_compile.PyCompileError as e:
            errors.append(f"Python 语法错误 {os.path.relpath(py_file, ROOT)}: {e}")

    # 4. Shell 语法检查
    if shutil.which("bash"):
        for sh_file in sorted(glob.glob(os.path.join(ROOT, "scripts", "*.sh"))):
            res = subprocess.run(["bash", "-n", sh_file], check=False, capture_output=True, text=True)
            if res.returncode != 0:
                errors.append(f"Shell 语法错误 {os.path.relpath(sh_file, ROOT)}: {res.stderr.strip()}")

    # 5. JS 语法检查
    if shutil.which("node"):
        for js_file in sorted(glob.glob(os.path.join(ROOT, "*.js"))):
            res = subprocess.run(["node", "--check", js_file], check=False, capture_output=True, text=True)
            if res.returncode != 0:
                errors.append(f"JS 语法错误 {os.path.relpath(js_file, ROOT)}: {res.stderr.strip()}")


def main():
    data_only = "--data-only" in sys.argv
    errors = []
    n_json = check_data_contracts(errors)
    if not data_only:
        check_static_contracts(errors)
    if errors:
        for e in errors:
            print(f"[FAIL] {e}", file=sys.stderr)
        sys.exit(1)
    mode = "data-only" if data_only else "full"
    print(f"[check_contracts] OK ({mode}, validated {n_json} JSON files)")


if __name__ == "__main__":
    main()
