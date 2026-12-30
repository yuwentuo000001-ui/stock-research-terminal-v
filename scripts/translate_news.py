#!/usr/bin/env python3
"""双源交叉比对财经新闻翻译与防幻觉校验模块。

设计原则（严格遵守零编造、不脑补补齐）：
1. 双独立免费翻译源交叉比对：
   - 主引擎：Google Translate 公共接口（translate.googleapis.com）
   - 辅引擎：MyMemory 公共翻译接口（api.mymemory.translated.net）
2. 严格防幻觉与数值量级校验（verify_translation）：
   - 提取原文与译文中的所有数值并按中英文量级统一换算（billion=1e9 / 亿=1e8 / million=1e6 / 万=1e4 / trillion=万亿=1e12）；
     可精准拦截机器翻译常见的「$22 Billion 误译为 22 亿美元（实际应为 220 亿美元）」十倍量级错误；
   - 严禁漏翻原文数字、严禁译文凭空新增原文中不存在的数字；
   - 拦截未翻译原文回显、过短截断与异常扩写；
   - 双源均失败或均未通过校验时，绝不胡编补齐，返回 None 保留原文等待下次重试。
3. 财经专名与常见媒体名规范化：不臆造生僻媒体中译，仅映射公认规范名称。
"""

import datetime as dt
import json
import math
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request


def now_utc_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

CJK_RE = re.compile(r"[\u4e00-\u9fff]")
KO_RE = re.compile(r"[\uac00-\ud7af]")

# 仅映射行业公认的权威中文媒体名；其余媒体保持原名，不生造音译
SOURCE_ZH = {
    "Yahoo Finance": "雅虎财经",
    "Yahoo Finance Video": "雅虎财经视频",
    "Bloomberg": "彭博社",
    "Reuters": "路透社",
    "AP": "美联社",
    "Associated Press": "美联社",
    "Investor's Business Daily": "投资者商业日报",
    "Seoul Economic Daily": "首尔经济日报",
    "NVIDIA Newsroom": "英伟达新闻中心",
    "SK hynix Newsroom": "SK 海力士新闻中心",
    "Intel IR": "英特尔投资者关系",
    "Oracle": "甲骨文官方",
}

# 财经专名译后规范化（只修正明显异译，不改写事实）
TERM_FIXES = [
    (re.compile(r"英维达|恩伟达|辉达"), "英伟达"),
    (re.compile(r"SK\s*海力士|SK海力士"), "SK 海力士"),
    (re.compile(r"吉加柏林|千兆柏林|柏林千兆工厂"), "柏林超级工厂"),
    (re.compile(r"黄仁勋\s*（?Jensen Huang）?"), "黄仁勋"),
    (re.compile(r"埃隆[·\s]*马斯克"), "埃隆·马斯克"),
    (re.compile(r"\s{2,}"), " "),
]

EN_MONTH_TO_NUM = {
    "jan": 1, "january": 1,
    "feb": 2, "february": 2,
    "mar": 3, "march": 3,
    "apr": 4, "april": 4,
    "may": 5,
    "jun": 6, "june": 6,
    "jul": 7, "july": 7,
    "aug": 8, "august": 8,
    "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10,
    "nov": 11, "november": 11,
    "dec": 12, "december": 12,
}

EN_WORD_NUMS = {
    "one": [1], "first": [1], "single": [1],
    "two": [2], "second": [2], "both": [2], "pair": [2], "double": [2], "twice": [2],
    "three": [3], "third": [3], "triple": [3],
    "four": [4], "fourth": [4], "quarter": [4],
    "five": [5], "fifth": [5], "fifths": [5],
    "six": [6], "sixth": [6],
    "seven": [7], "seventh": [7],
    "eight": [8], "eighth": [8],
    "nine": [9], "ninth": [9],
    "ten": [10], "tenth": [10],
    "dozen": [12],
    "hundred": [100], "hundreds": [100],
    "thousand": [1000], "thousands": [1000],
    "million": [1e6], "millions": [1e6],
    "billion": [1e9], "billions": [1e9],
    "trillion": [1e12], "trillions": [1e12],
    "half": [0.5, 50],
}

# 英文中带有单位量级的数字（如 $22 Billion, $10B, 2 Million, $6 trillion, $515 million）
EN_SCALED_NUM_RE = re.compile(
    r"(?<![A-Za-z0-9])"
    r"(?:US\$|\$|USD\s*)?"
    r"(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)"
    r"\s*(trillion|billion|million|thousand|[TBMK](?![A-Za-z0-9]))?",
    re.I,
)

# 中文数字 + 常见量级词（万亿/千亿/百亿/十亿/亿/千万/百万/万/千 或保留的 T/B/M/K）
ZH_SCALED_NUM_RE = re.compile(
    r"(?<![A-Za-z0-9])"
    r"(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)"
    r"\s*(万亿|兆|千亿|百亿|十亿|亿|千万|百万|万|千|[TBMK](?![A-Za-z0-9]))?"
)

# 代码/型号内嵌数字（如 Q4, D270, 13F, KOSE:A000660, 8:30）
EMBEDDED_NUM_RE = re.compile(r"\d+(?:\.\d+)?")

EN_SCALE_MAP = {
    "trillion": 1e12, "t": 1e12,
    "billion": 1e9, "b": 1e9,
    "million": 1e6, "m": 1e6,
    "thousand": 1e3, "k": 1e3,
}

ZH_SCALE_MAP = {
    "万亿": 1e12, "兆": 1e12, "T": 1e12, "t": 1e12,
    "千亿": 1e11,
    "百亿": 1e10,
    "十亿": 1e9, "B": 1e9, "b": 1e9,
    "亿": 1e8,
    "千万": 1e7,
    "百万": 1e6, "M": 1e6, "m": 1e6,
    "万": 1e4,
    "千": 1e3, "K": 1e3, "k": 1e3,
}

# 简单中文汉字数字（用于兼容如“第四季度”“一季度”“两周”匹配 Q4 / 2）
ZH_CHAR_DIGIT = {
    "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
    "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10,
}


def has_chinese(text: str) -> bool:
    return bool(CJK_RE.search(text or ""))


def needs_translation(text: str) -> bool:
    """判断文本是否以英文/韩文为主且尚未翻译为中文。"""
    s = (text or "").strip()
    if not s:
        return False
    cjk = len(CJK_RE.findall(s))
    latin_or_ko = len(re.findall(r"[A-Za-z]", s)) + len(KO_RE.findall(s))
    if cjk == 0 and latin_or_ko >= 4:
        return True
    # 极少汉字混入大段英文也视为需要翻译
    return cjk < 3 and latin_or_ko >= 20


def translate_source_name(src: str) -> str:
    s = (src or "").strip()
    if not s:
        return ""
    if s in SOURCE_ZH:
        return SOURCE_ZH[s]
    # 常见 .com 后缀归一化查询
    if s.endswith(".com") and s[:-4] in SOURCE_ZH:
        return SOURCE_ZH[s[:-4]]
    return s


def truncate_clean(text: str, max_len: int = 240) -> str:
    """按完整单词/句子边界截断，避免将英文单词拦腰截断（如 Stephen Sq）。"""
    s = re.sub(r"\s+", " ", text or "").strip()
    if len(s) <= max_len:
        return s
    cut = s[:max_len]
    # 优先在最后一个句末标点处截断（只要保留至少 60% 长度）
    for sep in (". ", "。 ", "? ", "! ", "；", "; "):
        pos = cut.rfind(sep)
        if pos >= int(max_len * 0.58):
            return cut[: pos + 1].strip()
    # 否则退到最后一个完整空格词边界
    sp = cut.rfind(" ")
    if sp >= int(max_len * 0.5):
        cut = cut[:sp].rstrip(" ,;:-—")
    return cut + "…"


def clean_source_for_mt(text: str) -> str:
    """清理 Yahoo/TIKR/Benzinga 抓取时的粘连前缀，不改动原文事实。"""
    s = re.sub(r"\s+", " ", text or "").strip()
    s = re.sub(r"^Key Takeaways(?=[A-Z0-9])", "Key Takeaways: ", s)
    s = re.sub(r"^Quick Read\s+", "", s)
    return s


def normalize_finance_zh(text: str) -> str:
    s = re.sub(r"[\u200b\u200c\u200d\ufeff]", "", text or "").strip()
    for pat, repl in TERM_FIXES:
        s = pat.sub(repl, s)
    return s.strip()


def _parse_num_str(raw: str):
    try:
        return float(raw.replace(",", ""))
    except Exception:
        return None


def extract_en_numbers(src: str):
    """提取英文原文中的全部数值（按量级归一化）与可派生自英文词的合法数字集合。

    返回 (required_nums, optional_nums):
    - required_nums: [(canonical_float, raw_token)]，原文显式出现的阿拉伯数字
    - optional_nums: set[float]，如 Sept. -> 9, Q4 -> 4, four -> 4, two -> 2
    """
    required = []
    seen_spans = []
    # 1. 先匹配带单位量级的显式数字
    for m in EN_SCALED_NUM_RE.finditer(src or ""):
        raw_num = m.group(1)
        unit = (m.group(2) or "").lower()
        val = _parse_num_str(raw_num)
        if val is None:
            continue
        # 避免将像 "D270" / "A000660" / "13F" / "8:30" 的单字母后缀误判为 B/M/K/T
        if unit in ("t", "b", "m", "k"):
            # 只有前面有 $ / US$ 或后面是空格/标点/结尾，且不是时间(8:30)或纯型号时才当量级
            prefix = (src[max(0, m.start() - 4): m.start()] or "")
            if unit == "m" and re.search(r":\d*$", prefix):
                unit = ""
            elif unit == "k" and re.search(r"10-?$", src[max(0, m.start() - 3): max(0, m.end() - 1)], re.I):
                unit = ""
        scale = EN_SCALE_MAP.get(unit, 1.0)
        required.append((val * scale, m.group(0).strip()))
        seen_spans.append((m.start(), m.end()))

    # 2. 补抓紧贴字母的数字（如 Q4, D270, 13F, A000660, 8:30 中的 30）
    for m in EMBEDDED_NUM_RE.finditer(src or ""):
        if any(a <= m.start() and m.end() <= b for a, b in seen_spans):
            continue
        val = _parse_num_str(m.group(0))
        if val is not None:
            required.append((val, m.group(0)))

    # 3. 合法派生数字（英文月份、季度、英文数词如 six -> 6, four-fifths -> 4, 5）
    optional = set()
    for word in re.findall(r"[A-Za-z]+", (src or "").lower()):
        if word in EN_MONTH_TO_NUM:
            optional.add(float(EN_MONTH_TO_NUM[word]))
        if word in EN_WORD_NUMS:
            for v in EN_WORD_NUMS[word]:
                optional.add(float(v))
    # 支持 "almost four times" -> 4 / "four-fifths" -> 4, 5, 80(%)
    low = (src or "").lower()
    if "four-fifths" in low or "four fifths" in low:
        optional.update({4.0, 5.0, 80.0})
    return required, optional


def extract_zh_numbers(zh: str):
    """提取中文译文中的全部阿拉伯数值（含中文万/亿/百万/万亿量级换算）及常见中文数字（如“第四季度”）。"""
    found = []
    seen_spans = []
    for m in ZH_SCALED_NUM_RE.finditer(zh or ""):
        raw_num = m.group(1)
        unit = m.group(2) or ""
        val = _parse_num_str(raw_num)
        if val is None:
            continue
        if unit.lower() == "k" and re.search(r"10-?$", zh[max(0, m.start() - 3): max(0, m.end() - 1)], re.I):
            unit = ""
        scale = ZH_SCALE_MAP.get(unit, 1.0)
        found.append((val * scale, m.group(0).strip()))
        seen_spans.append((m.start(), m.end()))

    # 补抓紧贴英文字母的数字（如 Q4, D270, 13F, A000660, 8:30 的 30）
    for m in EMBEDDED_NUM_RE.finditer(zh or ""):
        if any(a <= m.start() and m.end() <= b for a, b in seen_spans):
            continue
        val = _parse_num_str(m.group(0))
        if val is not None:
            found.append((val, m.group(0)))

    # 额外记录中文季度/序数（如“第四季度”“四季度”-> 4）用于匹配原文 Q4，但不计入虚构数字检查
    zh_word_vals = set()
    for m in re.finditer(r"第?([一二三四])季度", zh or ""):
        zh_word_vals.add(float(ZH_CHAR_DIGIT[m.group(1)]))
    for m in re.finditer(r"([一二两三四五六七八九十])(?:个?月|周|年|倍|次|家|项|天|日|只|股|支|个|笔|款|名|位)", zh or ""):
        zh_word_vals.add(float(ZH_CHAR_DIGIT[m.group(1)]))
    return found, zh_word_vals


def _num_close(a: float, b: float) -> bool:
    if a == b:
        return True
    if a == 0 or b == 0:
        return abs(a - b) < 1e-6
    return abs(a - b) / max(abs(a), abs(b)) <= 0.005


def verify_translation(src: str, zh: str):
    """严格防幻觉校验：
    返回 (ok: bool, reasons: list[str])。
    """
    reasons = []
    src_s = (src or "").strip()
    zh_s = (zh or "").strip()
    if not src_s or not zh_s:
        return False, ["empty"]

    # 1. 必须包含足够的中文且不能是原文原样回显
    if zh_s.lower() == src_s.lower():
        reasons.append("echo_source")
    cjk_cnt = len(CJK_RE.findall(zh_s))
    non_space = len(re.sub(r"\s+", "", zh_s))
    min_cjk = 4 if len(src_s) >= 20 else 2
    if cjk_cnt < min_cjk or (non_space > 0 and (cjk_cnt / non_space) < 0.22):
        reasons.append(f"low_cjk_ratio({cjk_cnt}/{non_space})")

    # 2. 拦截常见免费接口错误提示词
    bad_markers = ("MYMEMORY WARNING", "QUERY LENGTH LIMIT", "PLEASE SELECT TWO DISTINCT", "INVALID LANGUAGE PAIR")
    if any(bm in zh_s.upper() for bm in bad_markers):
        reasons.append("api_warning_text")

    # 3. 长度比防护：防止漏翻大半句或胡乱扩写
    if len(src_s) >= 25:
        ratio = len(zh_s) / len(src_s)
        if ratio < 0.14:
            reasons.append(f"too_short({ratio:.2f})")
        elif ratio > 1.65:
            reasons.append(f"too_long({ratio:.2f})")

    # 4. 数值与量级强一致核验（严防 $22B -> 22亿 十倍错翻、漏数字、编造新数字）
    en_req, en_opt = extract_en_numbers(src_s)
    zh_found, zh_words = extract_zh_numbers(zh_s)

    zh_vals = [v for v, _ in zh_found]
    zh_all = set(zh_vals) | zh_words
    en_req_vals = [v for v, _ in en_req]
    en_allowed = set(en_req_vals) | en_opt

    # 4a. 原文每个显式数字都必须在译文中找到等量级对应
    for val, tok in en_req:
        if not any(_num_close(val, zv) for zv in zh_all):
            reasons.append(f"missing_or_scale_mismatch:{tok}({val:g})")

    # 4b. 译文不得凭空多出原文中完全没有的新阿拉伯数字
    for zv, ztok in zh_found:
        if not any(_num_close(zv, ev) for ev in en_allowed):
            reasons.append(f"hallucinated_num:{ztok}({zv:g})")

    return (len(reasons) == 0), reasons


def _char_bigrams(s: str):
    clean = "".join(CJK_RE.findall(s or ""))
    if len(clean) < 2:
        return set(clean)
    return {clean[i: i + 2] for i in range(len(clean) - 1)}


def zh_similarity(a: str, b: str) -> float:
    sa, sb = _char_bigrams(a), _char_bigrams(b)
    if not sa or not sb:
        return 0.0
    return len(sa & sb) / max(1, len(sa | sb))


import threading

_MT_LOCK = threading.RLock()
_MYMEMORY_DISABLED = False
_GOOGLE_DISABLED = False
_MAX_FAIL_RETRIES = 3


def _http_get_json(url: str, timeout: int = 12):
    import gzip
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36",
            "Accept": "application/json, text/plain, */*",
            "Accept-Encoding": "gzip",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
        if (resp.headers.get("Content-Encoding") or "").lower() == "gzip" or raw[:2] == b"\x1f\x8b":
            try:
                raw = gzip.decompress(raw)
            except Exception:
                pass
        return json.loads(raw.decode("utf-8", errors="replace"))


def translate_google(text: str, timeout: int = 12):
    global _GOOGLE_DISABLED
    with _MT_LOCK:
        if _GOOGLE_DISABLED:
            return None
    q = urllib.parse.quote(text)
    url = f"https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q={q}"
    try:
        data = _http_get_json(url, timeout=timeout)
    except urllib.error.HTTPError as e:
        if e.code == 429:
            with _MT_LOCK:
                _GOOGLE_DISABLED = True
        raise
    if not isinstance(data, list) or not data or not isinstance(data[0], list):
        return None
    out = "".join(seg[0] for seg in data[0] if isinstance(seg, list) and seg and isinstance(seg[0], str))
    return normalize_finance_zh(out) if out.strip() else None


def translate_mymemory(text: str, timeout: int = 12):
    global _MYMEMORY_DISABLED
    with _MT_LOCK:
        if _MYMEMORY_DISABLED:
            return None
    src_lang = "ko" if KO_RE.search(text or "") else "en"
    params = {"q": text, "langpair": f"{src_lang}|zh-CN"}
    # 仅使用独立的 MYMEMORY_EMAIL，禁止从 SEC_USER_AGENT Secret 抽取邮箱发往第三方翻译接口
    mm_email = (os.environ.get("MYMEMORY_EMAIL") or "").strip()
    if mm_email and re.fullmatch(r"[\w.+-]+@[\w-]+\.[\w.-]+", mm_email):
        params["de"] = mm_email
    url = "https://api.mymemory.translated.net/get?" + urllib.parse.urlencode(params)
    try:
        data = _http_get_json(url, timeout=timeout)
    except urllib.error.HTTPError as e:
        if e.code == 429:
            with _MT_LOCK:
                _MYMEMORY_DISABLED = True
        raise
    if not isinstance(data, dict):
        return None
    if data.get("responseStatus") in (429, "429"):
        with _MT_LOCK:
            _MYMEMORY_DISABLED = True
        return None
    if data.get("responseStatus") not in (200, "200"):
        return None
    out = ((data.get("responseData") or {}).get("translatedText") or "").strip()
    if "MYMEMORY WARNING" in out.upper():
        with _MT_LOCK:
            _MYMEMORY_DISABLED = True
        return None
    return normalize_finance_zh(out) if out else None


def cross_translate_text(text: str, online: bool = True, pause_sec: float = 0.25):
    """双源交叉比对翻译单段文本。

    返回 dict:
      {
        "zh": str | None,
        "verified": bool,
        "crossChecked": bool,
        "engines": list[str],
        "similarity": float | None,
        "reasons": list[str],
        "transient": bool,
      }
    """
    cleaned = clean_source_for_mt(text)
    if not cleaned:
        return {"zh": "", "verified": True, "crossChecked": False, "engines": [], "similarity": None, "reasons": [], "transient": False}
    if not needs_translation(cleaned):
        return {"zh": cleaned, "verified": True, "crossChecked": False, "engines": ["native_zh"], "similarity": 1.0, "reasons": [], "transient": False}
    if not online:
        return {"zh": None, "verified": False, "crossChecked": False, "engines": [], "similarity": None, "reasons": ["offline"], "transient": True}

    cands = []
    transient_flags = []
    for name, fn in (("google", translate_google), ("mymemory", translate_mymemory)):
        with _MT_LOCK:
            skip = (name == "mymemory" and _MYMEMORY_DISABLED) or (name == "google" and _GOOGLE_DISABLED)
        if skip:
            cands.append((name, None, False, ["rate_limited_skip"]))
            transient_flags.append(True)
            continue
        try:
            # 跨线程串行化翻译请求与节流间隔，避免 3 线程同时打同一免费翻译端点触发 429
            with _MT_LOCK:
                zh = fn(cleaned)
                if pause_sec > 0:
                    time.sleep(pause_sec)
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError) as e:
            cands.append((name, None, False, [f"err:{type(e).__name__}"]))
            transient_flags.append(True)
            continue
        except Exception as e:
            cands.append((name, None, False, [f"err:{type(e).__name__}"]))
            transient_flags.append(False)
            continue
        if not zh:
            cands.append((name, None, False, ["empty_resp"]))
            transient_flags.append(True)
        else:
            ok, reasons = verify_translation(cleaned, zh)
            cands.append((name, zh, ok, reasons))
            transient_flags.append(False)

    passed = [(n, z) for n, z, ok, _ in cands if ok and z]
    if len(passed) >= 2:
        (n1, z1), (n2, z2) = passed[0], passed[1]
        sim = round(zh_similarity(z1, z2), 3)
        # 两个独立源都通过全部数值/量级/长度校验：优先采用主引擎 google 译文，并记录双源交叉确认
        return {
            "zh": z1,
            "verified": True,
            "crossChecked": True,
            "engines": [n1, n2],
            "similarity": sim,
            "reasons": [],
            "transient": False,
        }
    if len(passed) == 1:
        n1, z1 = passed[0]
        return {
            "zh": z1,
            "verified": True,
            "crossChecked": False,
            "engines": [n1],
            "similarity": None,
            "reasons": [f"{n}:{','.join(r)}" for n, _, ok, r in cands if not ok],
            "transient": False,
        }

    # 双源均未通过校验：绝不胡编补齐，诚实返回 None 保留原文
    fail_reasons = [f"{n}:{','.join(r)}" for n, _, _, r in cands]
    return {
        "zh": None,
        "verified": False,
        "crossChecked": False,
        "engines": [],
        "similarity": None,
        "reasons": fail_reasons,
        "transient": bool(transient_flags) and all(transient_flags),
    }


def _source_hash(title: str, summary: str) -> str:
    import hashlib
    return hashlib.sha1((title + "\n" + summary).encode("utf-8", errors="ignore")).hexdigest()[:12]


def translate_news_item(item: dict, online: bool = True, force: bool = False) -> bool:
    """原位为单条新闻补充 titleZh / summaryZh / sourceZh / translationMeta。

    返回是否产生了字段变更。
    保留原始 title / summary 不改写（保证去重与相关性过滤兼容、随时可对照原文）。
    """
    changed = False
    if not isinstance(item, dict):
        return False

    src_name = item.get("source") or ""
    src_zh = translate_source_name(src_name)
    if src_zh and src_zh != src_name and item.get("sourceZh") != src_zh:
        item["sourceZh"] = src_zh
        changed = True

    title = (item.get("title") or "").strip()
    summary = (item.get("summary") or "").strip()

    # 原文已经是中文（如手工精选新闻）：无需机器翻译
    if not needs_translation(title) and not needs_translation(summary):
        return changed

    meta = dict(item.get("translationMeta") or {})
    src_hash = _source_hash(title, summary)
    src_changed = bool(meta.get("srcHash") and meta.get("srcHash") != src_hash)

    # 同一原文连续失败达到冷却上限后不再每次全量重打翻译接口；原文改动时自动解除冷却
    if not force and not src_changed and int(meta.get("failCount") or 0) >= _MAX_FAIL_RETRIES:
        return changed

    need_t = needs_translation(title) and (force or src_changed or not (item.get("titleZh") and meta.get("verified")))
    need_s = needs_translation(summary) and (force or src_changed or not (item.get("summaryZh") and meta.get("verified")))
    if not need_t and not need_s:
        return changed

    engines = set(meta.get("engines") or []) if not src_changed else set()
    t_ok = bool(item.get("titleZh")) if not need_t else False
    s_ok = (not needs_translation(summary)) or bool(item.get("summaryZh")) if not need_s else False
    cross_checked = bool(meta.get("crossChecked")) if not src_changed else False
    transient_fail = False

    if need_t:
        res_t = cross_translate_text(title, online=online)
        if res_t["zh"] and res_t["verified"]:
            item["titleZh"] = res_t["zh"]
            t_ok = True
            engines.update(res_t["engines"])
            cross_checked = res_t["crossChecked"]
            changed = True
        else:
            meta["lastError"] = "; ".join(res_t["reasons"])[:160]
            transient_fail = bool(res_t.get("transient"))
            changed = True

    if need_s:
        res_s = cross_translate_text(summary, online=online)
        if res_s["zh"] and res_s["verified"]:
            item["summaryZh"] = res_s["zh"]
            s_ok = True
            engines.update(res_s["engines"])
            if not need_t:
                cross_checked = res_s["crossChecked"]
            else:
                cross_checked = cross_checked and res_s["crossChecked"]
            changed = True
        elif res_s["reasons"]:
            prev_err = meta.get("lastError") or ""
            add_err = "summary:" + "; ".join(res_s["reasons"])[:120]
            meta["lastError"] = (prev_err + " | " + add_err).strip(" |")[:200]
            if not need_t or transient_fail:
                transient_fail = bool(res_s.get("transient"))
            changed = True

    meta["srcHash"] = src_hash
    if t_ok:
        meta["verified"] = True
        meta["crossChecked"] = bool(cross_checked)
        meta["engines"] = sorted(engines)
        meta["updatedAt"] = now_utc_iso()
        if s_ok:
            meta.pop("lastError", None)
            meta["failCount"] = 0
        elif not transient_fail:
            meta["failCount"] = int(meta.get("failCount") or 0) + 1
        item["translationMeta"] = meta
    elif meta:
        meta["verified"] = False
        # 临时网络/限流故障不消耗永久冷却计数，下次定时更新可自动重试
        if not transient_fail:
            meta["failCount"] = int(meta.get("failCount") or 0) + 1
        meta["updatedAt"] = now_utc_iso()
        item["translationMeta"] = meta

    return changed
