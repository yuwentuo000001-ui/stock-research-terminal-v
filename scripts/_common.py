#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Python 数据管线公共工具（纯标准库）。

统一沉淀：
  - SEC EDGAR 合规 User-Agent 解析（优先读取 SEC_USER_AGENT 环境变量）
  - 带重试退避与 gzip 解压的 HTTP 抓取（支持 Retry-After）
  - 原子写盘（同目录临时文件 + os.replace，异常时自动清理临时文件）
  - 安全读取 JSON（with 上下文关闭句柄）
  - 宏观数据文件的统一 mark_stale_file
  - data/stocks.json 紧凑 ohlcv 格式化（供 update_data.py 写盘使用）
  - BLS Public Data API 请求（配置 BLS_API_KEY 时自动走 v2，未配置时回退 v1）
"""
import datetime as dt
import gzip
import json
import os
import re
import time
import urllib.error
import urllib.request
from zoneinfo import ZoneInfo

BJ = ZoneInfo("Asia/Shanghai")
ET = ZoneInfo("America/New_York")

# [FIX-B3-HOTFIX] 线上实测（Run 51740052978）SEC EDGAR 的 Akamai WAF 会对含 github.com / noreply 的
# User-Agent 全部返回 403 Forbidden；回退到经线上验证可稳定放行的默认 UA，同时优先读取 SEC_USER_AGENT
# 环境变量（建议在仓库 Secrets 中配置你自己的非 noreply 真实联系邮箱）。
DEFAULT_SEC_UA = "StockResearchTerminal/1.0 (yuwentuo000001-ui@example.com)"

BLS_API_V1_URL = "https://api.bls.gov/publicAPI/v1/timeseries/data/"
BLS_API_V2_URL = "https://api.bls.gov/publicAPI/v2/timeseries/data/"

_MISSING = object()


def sec_user_agent() -> str:
    ua = (os.environ.get("SEC_USER_AGENT") or "").strip()
    return ua or DEFAULT_SEC_UA


def read_json(path, default=_MISSING):
    """使用 with 上下文安全读取 UTF-8 JSON；指定 default 时失败返回 default。"""
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        if default is not _MISSING:
            return default
        raise


def atomic_write_text(path, text: str):
    """原子写文本文件：同目录临时文件 + os.replace，异常时清理临时文件。"""
    tmp = f"{path}.tmp.{os.getpid()}"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, path)
    except Exception:
        try:
            if os.path.exists(tmp):
                os.unlink(tmp)
        except OSError:
            pass
        raise


def atomic_write_json(path, obj, *, indent=None, separators=None, trailing_newline=False):
    """原子写 JSON 文件：同目录临时文件 + os.replace。"""
    kwargs = {"ensure_ascii": False}
    if indent is not None:
        kwargs["indent"] = indent
    if separators is not None:
        kwargs["separators"] = separators
    text = json.dumps(obj, **kwargs) + ("\n" if trailing_newline else "")
    atomic_write_text(path, text)


def mark_stale_file(path, err_msg, *, indent=1, serializer=None):
    """将已有数据文件标记为 stale: true 并记录 lastError（原子写盘）。"""
    if not os.path.exists(path):
        return
    try:
        old_data = read_json(path)
        if not isinstance(old_data, dict):
            return
        old_data["stale"] = True
        old_data["lastError"] = str(err_msg)
        old_data["dataAsOf"] = (
            old_data.get("dataAsOf")
            or (old_data.get("updatedAt") or "")[:10]
            or dt.datetime.now(BJ).date().isoformat()
        )
        if serializer is not None:
            atomic_write_text(path, serializer(old_data))
        else:
            atomic_write_json(path, old_data, indent=indent)
    except Exception:
        pass


def dump_stocks(data) -> str:
    """与 json.dumps(indent=2) 相同，但 ohlcv 的每一行 K 线写成单行，避免文件膨胀与格式反复抖动。"""
    text = json.dumps(data, ensure_ascii=False, indent=2) + "\n"

    def compact(m):
        rows = re.findall(r"\[([^\[\]]*?)\]", m.group(1), re.S)
        body = ",\n".join("        [" + ", ".join(x.strip() for x in r.split(",")) + "]" for r in rows)
        return '"ohlcv": [\n' + body + "\n      ]"

    # 仅匹配标准 indent=2 序列化出的多行非空二维数组，避免 "ohlcv": [] 跨行吞掉后续股票
    return re.sub(r'"ohlcv": \[\n((?:        \[[^\[\]]*\],?\n)+)      \]', compact, text)


def http_get_bytes(
    url: str,
    *,
    headers=None,
    data=None,
    timeout=45,
    tries=3,
    backoff=1.5,
    no_retry_codes=(403, 404),
):
    """带重试退避与 gzip 自动解压的 HTTP 请求，返回 (status, bytes)。"""
    h = dict(headers or {})
    last = None
    for i in range(max(1, tries)):
        try:
            req = urllib.request.Request(url, data=data, headers=h)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                raw = r.read()
                ce = (r.headers.get("Content-Encoding") or "").lower()
                if ce == "gzip" or raw[:2] == b"\x1f\x8b":
                    try:
                        raw = gzip.decompress(raw)
                    except OSError:
                        pass
                elif ce == "deflate":
                    import zlib
                    try:
                        raw = zlib.decompress(raw)
                    except zlib.error:
                        try:
                            raw = zlib.decompress(raw, -zlib.MAX_WBITS)
                        except zlib.error:
                            pass
                return r.status, raw
        except urllib.error.HTTPError as e:
            if e.code in no_retry_codes:
                raise
            last = e
            wait = None
            try:
                ra = e.headers.get("Retry-After") if e.headers else None
                if ra and ra.strip().isdigit():
                    wait = min(30.0, float(ra.strip()))
            except Exception:
                wait = None
            if i + 1 < tries:
                time.sleep(wait if wait is not None else backoff * (i + 1))
        except Exception as e:
            last = e
            if i + 1 < tries:
                time.sleep(backoff * (i + 1))
    raise last


def bls_api_endpoint() -> str:
    """根据是否配置 BLS_API_KEY 返回实际使用的 BLS API 端点（不含密钥）。"""
    return BLS_API_V2_URL if (os.environ.get("BLS_API_KEY") or "").strip() else BLS_API_V1_URL


def bls_api_request(series_ids, start_year, end_year, *, user_agent, timeout=45, tries=4):
    """调用 BLS Public Data API：配置 BLS_API_KEY 时自动走 v2，否则回退 v1。返回 (api_url, json_dict)。"""
    key = (os.environ.get("BLS_API_KEY") or "").strip()
    api_url = BLS_API_V2_URL if key else BLS_API_V1_URL
    payload = {
        "seriesid": list(series_ids),
        "startyear": str(start_year),
        "endyear": str(end_year),
    }
    if key:
        payload["registrationkey"] = key
    body = json.dumps(payload).encode("utf-8")
    _, raw = http_get_bytes(
        api_url,
        data=body,
        headers={
            "User-Agent": user_agent,
            "Accept": "application/json,*/*",
            "Content-Type": "application/json",
        },
        timeout=timeout,
        tries=tries,
        backoff=2.0,
    )
    return api_url, json.loads(raw.decode("utf-8", "replace"))
