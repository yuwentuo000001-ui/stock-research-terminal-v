#!/usr/bin/env python3
"""生成搜索用的美股 + 港股全量名单 data/universe.json。

数据来源（均为交易所/监管机构公开文件）：
  * 美股：NASDAQ Trader 证券目录 nasdaqlisted.txt / otherlisted.txt
          （备用：SEC company_tickers_exchange.json）
  * 港股：港交所《证券名单》ListOfSecurities.xlsx（英文）/ ListOfSecurities_c.xlsx（中文）

输出格式（紧凑的数组格式）：
  {"updatedAt": ..., "fields": ["symbol","nameZh","nameEn","exchange","market"],
   "counts": {"US": n, "HK": m}, "t2s": "...(繁简不同的字符映射，供前端把繁体输入转成简体)",
   "rows": [["AAPL","苹果","Apple Inc.","NASDAQ","US"], ["0700.HK","腾讯控股","TENCENT","HKEX","HK"], ...]}

任何一个上游下载失败时保留已有的 universe.json 并以 0 退出，保证 GitHub Actions 不会因此失败。
仅依赖 Python 标准库。
"""
import io
import json
import os
import re
import sys
import urllib.request
import zipfile
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
if HERE not in sys.path:
    sys.path.insert(0, HERE)
from _common import atomic_write_json, http_get_bytes, read_json, sec_user_agent  # noqa: E402

OUT = os.path.join(ROOT, "data", "universe.json")

NASDAQ_LISTED = "https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt"
OTHER_LISTED = "https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt"
SEC_TICKERS = "https://www.sec.gov/files/company_tickers_exchange.json"
HKEX_EN = "https://www.hkex.com.hk/eng/services/trading/securities/securitieslists/ListOfSecurities.xlsx"
HKEX_ZH = "https://www.hkex.com.hk/chi/services/trading/securities/securitieslists/ListOfSecurities_c.xlsx"
CNINFO_A_STOCKS = "https://www.cninfo.com.cn/new/data/szse_stock.json"
CNINFO_BJ_STOCKS = "https://www.cninfo.com.cn/new/data/bj_stock.json"
EASTMONEY_CN_URL = (
    "https://push2.eastmoney.com/api/qt/clist/get?"
    "pn={pn}&pz=200&po=1&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f12"
    "&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048&fields=f12,f13,f14"
)

UA = "Mozilla/5.0 (compatible; stock-research-terminal/1.0; +https://github.com/yuwentuo000001-ui/stock-research-terminal-v)"
# [FIX-B3] 统一由 _common.sec_user_agent() 提供合规 SEC UA（优先环境变量 SEC_USER_AGENT）
SEC_UA = sec_user_agent()


def log(*a):
    print("[universe]", *a, flush=True)


def download(url, ua=UA, timeout=90):
    _, raw = http_get_bytes(url, headers={"User-Agent": ua}, timeout=timeout, tries=3, backoff=1.5)
    return raw


# ---------------------------------------------------------------- 繁 -> 简
def load_t2s():
    chars, phrases = {}, {}
    p = os.path.join(HERE, "t2s_chars.txt")
    if os.path.exists(p):
        with open(p, encoding="utf-8") as f:
            for line in f:
                if line.startswith("#") or "\t" not in line:
                    continue
                k, v = line.rstrip("\n").split("\t", 1)
                vals = v.split(" ")
                # [FIX-B3] 原先 next((x for x in vals if x != k), vals[0]) 会跳过 OpenCC 刻意保留的首候选 k，
                # 破坏 895 条 @tofu-risk 缺字保护并把 沈/像/坏 误转为 沉/象/坯；改为严格尊重首候选 vals[0]
                pick = vals[0]
                if pick != k:
                    chars[k] = pick
    p = os.path.join(HERE, "t2s_phrases.txt")
    if os.path.exists(p):
        with open(p, encoding="utf-8") as f:
            for line in f:
                if line.startswith("#") or "\t" not in line:
                    continue
                k, v = line.rstrip("\n").split("\t", 1)
                v = v.split(" ")[0]
                if v != k:
                    phrases[k] = v
    return chars, phrases


T2S_CHARS, T2S_PHRASES = load_t2s()
_PHRASE_KEYS = sorted(T2S_PHRASES, key=len, reverse=True)
_PHRASE_RE = re.compile("|".join(re.escape(k) for k in _PHRASE_KEYS)) if _PHRASE_KEYS else None


def t2s(s):
    if not s:
        return s
    if _PHRASE_RE:
        s = _PHRASE_RE.sub(lambda m: T2S_PHRASES[m.group(0)], s)
    return "".join(T2S_CHARS.get(c, c) for c in s)


def halfwidth(s):
    return "".join(chr(ord(c) - 0xFEE0) if 0xFF01 <= ord(c) <= 0xFF5E else c for c in s)


# ---------------------------------------------------------------- 美股中文名（人工整理）
# [FIX-B3] 清理重复键（原字典重复定义了 MNSO/WB/NIO/XPEV/LI/SPOT）
US_ZH = {
    "AAPL": "苹果", "MSFT": "微软", "NVDA": "英伟达", "TSLA": "特斯拉", "GOOGL": "谷歌-A", "GOOG": "谷歌-C",
    "AMZN": "亚马逊", "META": "Meta（脸书）", "TSM": "台积电", "AVGO": "博通", "AMD": "超微半导体", "INTC": "英特尔",
    "ORCL": "甲骨文", "SPCX": "SpaceX", "MU": "美光科技", "QCOM": "高通", "ASML": "阿斯麦", "NFLX": "奈飞", "LLY": "礼来",
    "BRK.A": "伯克希尔-A", "BRK.B": "伯克希尔-B", "PLTR": "帕兰提尔", "COIN": "Coinbase", "BABA": "阿里巴巴",
    "PDD": "拼多多", "JD": "京东", "BIDU": "百度", "NIO": "蔚来", "XPEV": "小鹏汽车", "LI": "理想汽车",
    "BILI": "哔哩哔哩", "TME": "腾讯音乐", "NTES": "网易", "BEKE": "贝壳", "FUTU": "富途控股", "TIGR": "老虎证券",
    "ZTO": "中通快递", "YUMC": "百胜中国", "HTHT": "华住集团", "TCOM": "携程集团", "TAL": "好未来", "EDU": "新东方",
    "VIPS": "唯品会", "IQ": "爱奇艺", "WB": "微博", "MNSO": "名创优品", "ZH": "知乎", "XNET": "迅雷",
    "GDS": "万国数据", "VNET": "世纪互联", "KC": "金山云", "ATHM": "汽车之家", "BZ": "BOSS直聘", "LU": "陆金所",
    "QFIN": "奇富科技", "JKS": "晶科能源", "DQ": "大全新能源", "CSIQ": "阿特斯", "YMM": "满帮", "ZLAB": "再鼎医药",
    "HCM": "和黄医药", "ONC": "百济神州", "BGNE": "百济神州", "LEGN": "传奇生物", "NOAH": "诺亚控股", "SNP": "中国石化",
    "PTR": "中国石油", "CEO": "中海油", "CHL": "中国移动", "CHA": "中国电信", "LFC": "中国人寿", "ACH": "中国铝业",
    "ZNH": "中国南方航空", "CEA": "中国东方航空", "SHI": "上石化", "HNP": "华能国际", "GSH": "广深铁路",
    "YRD": "宜人智科", "FINV": "信也科技", "LX": "乐信", "TUYA": "涂鸦智能", "DDL": "叮咚买菜",
    "GOTU": "高途", "DAO": "网易有道", "MOMO": "挚文集团（陌陌）", "YY": "欢聚集团", "HUYA": "虎牙", "DOYU": "斗鱼",
    "SOHU": "搜狐", "SINA": "新浪", "ATAT": "亚朵", "YSG": "逸仙电商", "CD": "秦淮数据",
    "WRD": "文远知行", "PONY": "小马智行", "ZK": "极氪", "LOT": "路特斯科技", "ZEEKR": "极氪",
    "BYDDY": "比亚迪", "XIACY": "小米集团", "TCEHY": "腾讯控股",
    "MPNGY": "美团", "NTDOY": "任天堂", "SONY": "索尼", "TM": "丰田汽车", "HMC": "本田汽车", "SMFG": "三井住友",
    "MUFG": "三菱日联", "SKM": "SK电信", "KB": "KB金融", "PKX": "浦项制铁", "INFY": "印孚瑟斯", "WIT": "维布络",
    "SE": "冬海集团（SEA）", "GRAB": "Grab", "CPNG": "酷澎", "SHOP": "Shopify", "MELI": "MercadoLibre",
    "NU": "Nu控股", "SPOT": "Spotify", "UBER": "优步", "LYFT": "Lyft", "ABNB": "爱彼迎", "DASH": "DoorDash",
    "SNOW": "Snowflake", "CRM": "赛富时", "ADBE": "奥多比", "NOW": "ServiceNow", "INTU": "财捷", "IBM": "IBM",
    "CSCO": "思科", "TXN": "德州仪器", "AMAT": "应用材料", "LRCX": "拉姆研究", "KLAC": "科磊", "ARM": "Arm",
    "MRVL": "迈威尔科技", "NXPI": "恩智浦", "ON": "安森美", "MCHP": "微芯科技", "ADI": "亚德诺", "SMCI": "超微电脑",
    "DELL": "戴尔科技", "HPQ": "惠普", "HPE": "慧与", "WDC": "西部数据", "STX": "希捷科技", "SNDK": "闪迪",
    "ANET": "阿里斯塔网络", "PANW": "派拓网络", "CRWD": "CrowdStrike", "ZS": "Zscaler", "NET": "Cloudflare",
    "DDOG": "Datadog", "MDB": "MongoDB", "TEAM": "Atlassian", "WDAY": "Workday", "APP": "Applovin",
    "RBLX": "Roblox", "U": "Unity", "TTD": "The Trade Desk", "PYPL": "PayPal", "XYZ": "Block", "SQ": "Block",
    "HOOD": "Robinhood", "MSTR": "Strategy（微策略）", "MARA": "MARA控股", "RIOT": "Riot平台", "CRCL": "Circle",
    "V": "Visa", "MA": "万事达", "AXP": "美国运通", "JPM": "摩根大通", "BAC": "美国银行", "WFC": "富国银行",
    "C": "花旗集团", "GS": "高盛", "MS": "摩根士丹利", "SCHW": "嘉信理财", "BLK": "贝莱德", "COF": "第一资本",
    "WMT": "沃尔玛", "COST": "好市多", "TGT": "塔吉特", "HD": "家得宝", "LOW": "劳氏", "MCD": "麦当劳",
    "SBUX": "星巴克", "KO": "可口可乐", "PEP": "百事", "PG": "宝洁", "NKE": "耐克", "LULU": "露露乐蒙",
    "DIS": "迪士尼", "CMCSA": "康卡斯特", "T": "AT&T", "VZ": "威瑞森", "TMUS": "T-Mobile", "CHTR": "特许通讯",
    "JNJ": "强生", "PFE": "辉瑞", "MRK": "默沙东", "ABBV": "艾伯维", "BMY": "百时美施贵宝", "MRNA": "Moderna",
    "NVO": "诺和诺德", "AZN": "阿斯利康", "NVS": "诺华", "SNY": "赛诺菲", "GSK": "葛兰素史克", "AMGN": "安进",
    "GILD": "吉利德科学", "REGN": "再生元", "VRTX": "福泰制药", "UNH": "联合健康", "CVS": "西维斯", "TMO": "赛默飞",
    "ABT": "雅培", "MDT": "美敦力", "ISRG": "直觉外科", "XOM": "埃克森美孚", "CVX": "雪佛龙", "COP": "康菲石油",
    "OXY": "西方石油", "SLB": "斯伦贝谢", "BA": "波音", "LMT": "洛克希德马丁", "RTX": "雷神技术", "NOC": "诺斯罗普格鲁曼",
    "GD": "通用动力", "GE": "通用电气航空航天", "GEV": "GE Vernova", "CAT": "卡特彼勒", "DE": "迪尔", "MMM": "3M",
    "HON": "霍尼韦尔", "UPS": "联合包裹", "FDX": "联邦快递", "F": "福特汽车", "GM": "通用汽车", "RIVN": "Rivian",
    "LCID": "Lucid", "STLA": "斯特兰蒂斯", "RKLB": "Rocket Lab",
    "ASTS": "AST太空移动", "OKLO": "Oklo", "SMR": "NuScale电力", "CEG": "Constellation能源", "VST": "Vistra",
    "NEE": "新纪元能源", "CCJ": "卡梅科", "IONQ": "IonQ", "RGTI": "Rigetti", "QBTS": "D-Wave量子", "SOUN": "SoundHound",
    "AI": "C3.ai", "TEM": "Tempus AI", "NBIS": "Nebius", "CRWV": "CoreWeave", "RDDT": "Reddit", "SNAP": "Snap",
    "PINS": "Pinterest", "ROKU": "Roku", "ZM": "Zoom", "DOCU": "DocuSign", "EBAY": "eBay",
    "ETSY": "Etsy", "W": "Wayfair", "CHWY": "Chewy", "CVNA": "Carvana", "DKNG": "DraftKings", "MAR": "万豪国际",
    "HLT": "希尔顿", "BKNG": "Booking", "EXPE": "亿客行", "DAL": "达美航空", "UAL": "美国联合航空", "AAL": "美国航空",
    "LUV": "西南航空", "CCL": "嘉年华邮轮", "RCL": "皇家加勒比", "SPY": "标普500 ETF", "QQQ": "纳指100 ETF",
    "DIA": "道指 ETF", "IWM": "罗素2000 ETF", "VOO": "标普500 ETF-先锋", "VTI": "全美股市 ETF", "ARKK": "ARK创新 ETF",
    "SMH": "半导体 ETF", "SOXX": "半导体 ETF-iShares", "GLD": "黄金 ETF", "SLV": "白银 ETF", "TLT": "20年期美债 ETF",
    "TQQQ": "三倍做多纳指 ETF", "SQQQ": "三倍做空纳指 ETF", "KWEB": "中概互联网 ETF", "FXI": "中国大型股 ETF",
    "MCHI": "MSCI中国 ETF", "ASHR": "沪深300 ETF", "YINN": "三倍做多富时中国 ETF", "EEM": "新兴市场 ETF",
    "IBIT": "比特币 ETF-iShares", "BITO": "比特币策略 ETF", "XLF": "金融板块 ETF", "XLK": "科技板块 ETF",
    "XLE": "能源板块 ETF", "XLV": "医疗板块 ETF", "SCHD": "美国红利 ETF", "JEPI": "股票溢价收益 ETF",
    "SOXL": "三倍做多半导体 ETF", "NVDL": "两倍做多英伟达 ETF", "TSLL": "两倍做多特斯拉 ETF", "USO": "原油 ETF",
    "UNG": "天然气 ETF", "GDX": "金矿股 ETF", "HYG": "高收益债 ETF", "IEF": "7-10年美债 ETF", "SHY": "1-3年美债 ETF",
    "VWO": "新兴市场 ETF-先锋", "EWJ": "日本 ETF", "EWY": "韩国 ETF", "EWT": "台湾 ETF", "INDA": "印度 ETF",
}
# 常用别名（仅用于搜索匹配，不显示）：代码 -> 别名列表
US_ALIAS = {
    "META": ["脸书", "FACEBOOK", "FB"], "GOOGL": ["谷歌", "GOOGLE", "ALPHABET"], "GOOG": ["谷歌", "GOOGLE", "ALPHABET"],
    "AMD": ["超威", "AMD超微"], "BABA": ["阿里"], "TSM": ["台积"], "PDD": ["拼多多", "TEMU"], "BIDU": ["百度"],
    "BRK.B": ["伯克希尔", "巴菲特"], "BRK.A": ["伯克希尔", "巴菲特"], "TCEHY": ["腾讯"], "MPNGY": ["美团"],
}

# [FIX-B3] 清理重复键（原字典重复定义了 0981.HK）
HK_ALIAS = {
    "0700.HK": ["腾讯"], "9988.HK": ["阿里", "阿里巴巴"], "3690.HK": ["美团"], "1810.HK": ["小米"],
    "0981.HK": ["中芯", "中芯国际"], "9618.HK": ["京东"], "9999.HK": ["网易"], "1024.HK": ["快手"],
    "1211.HK": ["比亚迪"], "2015.HK": ["理想", "理想汽车"], "9868.HK": ["小鹏", "小鹏汽车"], "9866.HK": ["蔚来"],
    "0005.HK": ["汇丰", "HSBC"], "0388.HK": ["港交所", "香港交易所"], "0941.HK": ["中移动", "中国移动"],
    "2318.HK": ["平安", "中国平安"], "1299.HK": ["友邦"], "0883.HK": ["中海油"],
}


# ---------------------------------------------------------------- 美股
EXCH_MAP = {"N": "NYSE", "A": "AMEX", "P": "AMEX", "F": "NYSE", "Z": "CBOE", "V": "IEX"}
NAME_SUFFIX = re.compile(
    r"(\s+-\s+|\s+)(Common Stock|Ordinary Shares?|American Depositary Shares?|Class [A-Z] Common Stock|"
    r"Class [A-Z] Ordinary Shares?|Common Shares?|Capital Stock|Common Units)\b.*$", re.I)
NON_EQUITY = re.compile(r"Preferred|Preference|Warrants?\b|\bRights?\b|\bNotes due\b|Debenture|Subordinated|Pfd", re.I)
IS_ADR = re.compile(r"American Depositary Shares|\bADRs?\b", re.I)
IS_UNIT = re.compile(r"\bUnits?\b", re.I)


def non_equity(name):
    name = name or ""
    if not NON_EQUITY.search(name):
        return False
    # ADR 描述里常出现 “representing the right to receive …” 或 “preferred shares”，仍是股票
    if IS_ADR.search(name) and not re.search(r"Depositary Shares,?\s+(each\s+)?rep", name, re.I):
        return False
    # SPAC 单位描述里会提到附带的 warrant / right，仍保留
    if IS_UNIT.search(name) and not re.search(r"Preferred|Preference|Notes", name, re.I):
        return False
    return True


def clean_us_name(n):
    n = re.sub(r"\s+", " ", (n or "").strip())
    n2 = NAME_SUFFIX.sub("", n)
    n2 = re.sub(r"\s*\((Each|each) representing.*$", "", n2)
    n2 = re.sub(r"\s+American Depositary Shares.*$", "", n2, flags=re.I)
    return n2.strip(" ,") or n


def parse_pipe(data):
    text = data.decode("utf-8", "replace")
    lines = [l for l in text.splitlines() if l and not l.startswith("File Creation Time")]
    header = lines[0].split("|")
    return [dict(zip(header, l.split("|"))) for l in lines[1:]]


def build_us():
    rows, seen = [], set()
    try:
        nl = parse_pipe(download(NASDAQ_LISTED))
        ol = parse_pipe(download(OTHER_LISTED))
        for r in nl:
            sym = (r.get("Symbol") or "").strip()
            if not sym or r.get("Test Issue") == "Y" or r.get("NextShares") == "Y":
                continue
            if not re.fullmatch(r"[A-Z][A-Z0-9.\-]{0,9}", sym):
                continue
            if non_equity(r.get("Security Name")) and sym not in US_ZH:
                continue
            if sym in seen:
                continue
            seen.add(sym)
            rows.append([sym, US_ZH.get(sym, ""), clean_us_name(r.get("Security Name")), "NASDAQ", "US"])
        for r in ol:
            sym = (r.get("ACT Symbol") or "").strip()
            ex = EXCH_MAP.get((r.get("Exchange") or "").strip())
            if not sym or not ex or r.get("Test Issue") == "Y":
                continue
            if "$" in sym or not re.fullmatch(r"[A-Z][A-Z0-9.\-]{0,9}", sym):
                continue  # 优先股等
            if non_equity(r.get("Security Name")) and sym not in US_ZH:
                continue
            if sym in seen:
                continue
            seen.add(sym)
            rows.append([sym, US_ZH.get(sym, ""), clean_us_name(r.get("Security Name")), ex, "US"])
        log("US from NASDAQ Trader:", len(rows))
    except Exception as e:  # 备用：SEC
        log("NASDAQ Trader failed:", e, "-> trying SEC")
        rows, seen = [], set()
        d = json.loads(download(SEC_TICKERS, ua=SEC_UA).decode("utf-8"))
        idx = {f: i for i, f in enumerate(d["fields"])}
        for it in d["data"]:
            sym = str(it[idx["ticker"]]).strip().upper()
            exn = str(it[idx["exchange"]] or "")
            ex = {"Nasdaq": "NASDAQ", "NYSE": "NYSE", "CBOE": "CBOE"}.get(exn, exn.upper() or "US")
            if not sym or sym in seen:
                continue
            seen.add(sym)
            rows.append([sym, US_ZH.get(sym, ""), clean_us_name(it[idx["name"]]), ex, "US"])
        log("US from SEC:", len(rows))
    if len(rows) < 3000:
        raise RuntimeError("US list too small: %d" % len(rows))
    return rows


# ---------------------------------------------------------------- 港股（读取 xlsx，标准库实现）
NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}


def read_xlsx(data):
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        shared = []
        if "xl/sharedStrings.xml" in z.namelist():
            root = ET.fromstring(z.read("xl/sharedStrings.xml"))
            for si in root.findall("m:si", NS):
                shared.append("".join(t.text or "" for t in si.iter("{%s}t" % NS["m"])))
        sheet = sorted(n for n in z.namelist() if n.startswith("xl/worksheets/sheet"))[0]
        root = ET.fromstring(z.read(sheet))
    out = []
    for row in root.iter("{%s}row" % NS["m"]):
        vals = {}
        next_ci = 0
        for c in row.findall("m:c", NS):
            ref = c.get("r") or ""
            m_col = re.match(r"[A-Z]+", ref)
            if m_col:
                ci = 0
                for ch in m_col.group(0):
                    ci = ci * 26 + ord(ch) - 64
                ci -= 1
            else:
                ci = next_ci
            next_ci = ci + 1
            t = c.get("t")
            if t == "s":
                v = c.find("m:v", NS)
                val = shared[int(v.text)] if v is not None else ""
            elif t == "inlineStr":
                val = "".join(x.text or "" for x in c.iter("{%s}t" % NS["m"]))
            else:
                v = c.find("m:v", NS)
                val = v.text if v is not None else ""
            vals[ci] = val
        if vals:
            out.append([vals.get(i, "") for i in range(max(vals) + 1)])
    return out


HK_KEEP_CATS = {"Equity", "Exchange Traded Products", "Real Estate Investment Trusts"}


def build_hk():
    en = read_xlsx(download(HKEX_EN))
    zh = read_xlsx(download(HKEX_ZH))
    zh_name = {str(r[0]).strip(): str(r[1]).strip() for r in zh[3:] if r and len(r) >= 2 and r[0]}
    rows = []
    for r in en[3:]:
        if not r or not r[0] or len(r) < 4:
            continue
        code = str(r[0]).strip()
        if not re.fullmatch(r"\d{5}", code) or r[2] not in HK_KEEP_CATS:
            continue
        cur = str(r[16]).strip() if len(r) > 16 else ""
        if cur == "RMB" and code.startswith("8"):
            continue  # 人民币柜台与港币柜台重复，只保留港币柜台
        name_en = re.sub(r"\s+", " ", str(r[1]).strip())
        name_zh = halfwidth(zh_name.get(code, ""))
        name_zh = t2s(name_zh).replace("－", "-").strip()
        name_zh = re.sub(r"\s+", "", name_zh)
        sym = (code[1:] if code.startswith("0") else code) + ".HK"
        rows.append([sym, name_zh, name_en, "HKEX", "HK"])
    if len(rows) < 1500:
        raise RuntimeError("HK list too small: %d" % len(rows))
    log("HK from HKEX:", len(rows))
    return rows


CN_ALIAS = {
    "600519.SS": ["茅台", "贵州茅台"],
    "000858.SZ": ["五粮液"],
    "300750.SZ": ["宁王", "宁德", "宁德时代"],
    "002594.SZ": ["比亚迪"],
    "601318.SS": ["平安", "中国平安"],
    "600036.SS": ["招行", "招商银行"],
    "601398.SS": ["工行", "工商银行"],
    "601988.SS": ["中行", "中国银行"],
    "601288.SS": ["农行", "农业银行"],
    "601939.SS": ["建行", "建设银行"],
    "688981.SS": ["中芯", "中芯国际"],
    "688256.SS": ["寒武纪"],
    "000001.SZ": ["平安银行"],
    "600900.SS": ["长电", "长江电力"],
    "601899.SS": ["紫金", "紫金矿业"],
    "000333.SZ": ["美的", "美的集团"],
    "000651.SZ": ["格力", "格力电器"],
    "601138.SS": ["工业富联"],
    "300308.SZ": ["中际旭创"],
    "300502.SZ": ["新易盛"],
    "688041.SS": ["海光", "海光信息"],
    "002371.SZ": ["北方华创"],
    "600276.SS": ["恒瑞", "恒瑞医药"],
    "300059.SZ": ["东财", "东方财富"],
    "600030.SS": ["中信", "中信证券"],
}


def cn_exchange_and_suffix(code):
    """按 6 位 A 股证券代码归属交易所（仅保留沪/深/北 A 股，排除 B 股）。"""
    if not re.fullmatch(r"\d{6}", code):
        return None, None
    if code.startswith(("60", "68")):
        return "SSE", ".SS"
    if code.startswith(("00", "30")):
        return "SZSE", ".SZ"
    if code.startswith(("43", "83", "87", "88", "92")):
        return "BSE", ".BJ"
    return None, None


def _build_cn_cninfo(old_cn=None):
    """主源：中国证监会指定信息披露平台巨潮资讯官方股票字典（单文件 JSON，含拼音首字母）。"""
    seen = {}
    bj_failed = False
    for url, allow_empty_cat in ((CNINFO_A_STOCKS, False), (CNINFO_BJ_STOCKS, True)):
        try:
            raw = download(url, timeout=45)
            doc = json.loads(raw.decode("utf-8", errors="replace"))
        except Exception as e:
            log("CNINFO fetch failed:", url, repr(e))
            if not allow_empty_cat:
                raise
            bj_failed = True
            continue
        for it in (doc.get("stockList") or []):
            if not isinstance(it, dict):
                continue
            code = str(it.get("code") or "").strip()
            cat = str(it.get("category") or "").strip()
            if not allow_empty_cat and cat and ("A股" not in cat and "北交所" not in cat):
                continue
            ex, suf = cn_exchange_and_suffix(code)
            if not ex:
                continue
            name_zh = re.sub(r"\s+", "", halfwidth(str(it.get("zwjc") or "").strip()))
            if not name_zh:
                continue
            pinyin = re.sub(r"[^A-Za-z0-9]", "", str(it.get("pinyin") or "")).upper()
            sym = code + suf
            if sym not in seen:
                seen[sym] = [sym, name_zh, pinyin, ex, "CN"]
    if bj_failed and old_cn:
        restored_bj = 0
        for r in old_cn:
            if isinstance(r, list) and len(r) >= 5 and str(r[0]).endswith(".BJ") and r[0] not in seen:
                seen[r[0]] = r
                restored_bj += 1
        if restored_bj:
            log("CNINFO BJ failed; preserved cached .BJ rows:", restored_bj)
    rows = list(seen.values())
    if len(rows) < 3000:
        raise RuntimeError("CNINFO A-share list too small: %d" % len(rows))
    log("CN from CNINFO:", len(rows))
    return rows


def _build_cn_eastmoney():
    """备用源：东方财富公开沪深京 A 股列表（分页拉取，仅在巨潮不可达时启用）。"""
    import time
    seen = {}
    for pn in range(1, 45):
        raw = download(EASTMONEY_CN_URL.format(pn=pn), timeout=30)
        doc = json.loads(raw.decode("utf-8", errors="replace"))
        diff = ((doc.get("data") or {}).get("diff")) or []
        if not diff:
            break
        for it in diff:
            if not isinstance(it, dict):
                continue
            code = str(it.get("f12") or "").strip()
            ex, suf = cn_exchange_and_suffix(code)
            if not ex:
                continue
            name_zh = re.sub(r"\s+", "", halfwidth(str(it.get("f14") or "").strip()))
            if not name_zh or name_zh == "-":
                continue
            sym = code + suf
            if sym not in seen:
                seen[sym] = [sym, name_zh, "", ex, "CN"]
        if len(diff) < 200:
            break
        time.sleep(0.25)
    rows = list(seen.values())
    if len(rows) < 3000:
        raise RuntimeError("Eastmoney A-share list too small: %d" % len(rows))
    log("CN from Eastmoney:", len(rows))
    return rows


def build_cn(old_cn=None):
    try:
        return _build_cn_cninfo(old_cn=old_cn)
    except Exception as e:
        log("CNINFO failed, falling back to Eastmoney:", repr(e))
        return _build_cn_eastmoney()


def compact_t2s():
    # 前端使用：繁体字符 + 简体字符 成对拼接
    return "".join(k + v for k, v in sorted(T2S_CHARS.items()) if len(k) == 1 and len(v) == 1 and ord(k) <= 0xFFFF and ord(v) <= 0xFFFF)  # 仅 BMP 字符，保证前端按 UTF-16 成对解析不错位


def main():
    import concurrent.futures
    old = read_json(OUT, None) if os.path.exists(OUT) else None
    old_rows = (old.get("rows") or []) if isinstance(old, dict) else []
    old_by_mk = {"US": [], "HK": [], "CN": []}
    for r in old_rows:
        if isinstance(r, list) and len(r) >= 5 and r[4] in old_by_mk:
            old_by_mk[r[4]].append(r)

    def fetch_market(name, fn):
        try:
            return fn(), True
        except Exception as e:
            log(f"{name} download/parse failed:", repr(e))
            if old_by_mk[name]:
                log(f"keeping existing {name} rows ({len(old_by_mk[name])})")
                return old_by_mk[name], False
            return [], False

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        f_us = pool.submit(fetch_market, "US", build_us)
        f_hk = pool.submit(fetch_market, "HK", build_hk)
        f_cn = pool.submit(fetch_market, "CN", lambda: build_cn(old_cn=old_by_mk["CN"]))
        us, us_ok = f_us.result()
        hk, hk_ok = f_hk.result()
        cn, cn_ok = f_cn.result()

    failed_markets = [mk for mk, ok in (("US", us_ok), ("HK", hk_ok), ("CN", cn_ok)) if not ok]
    if not us_ok and not hk_ok and not cn_ok:
        if old:
            log("all markets failed; keeping existing data/universe.json")
            return 1
        log("all markets failed and no existing universe.json; aborting")
        return 1

    us.sort(key=lambda r: r[0])
    hk.sort(key=lambda r: r[0])
    cn.sort(key=lambda r: r[0])
    all_rows = us + hk + cn
    all_syms = {r[0] for r in all_rows}
    merged_aliases = list(US_ALIAS.items()) + list(HK_ALIAS.items()) + list(CN_ALIAS.items())
    aliases = {k: v for k, v in merged_aliases if k in all_syms}
    out = {
        "updatedAt": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
        "sources": [
            "NASDAQ Trader symbol directory",
            "HKEX List of Securities",
            "CNINFO 巨潮资讯 A 股名单",
        ],
        "fields": ["symbol", "nameZh", "nameEn", "exchange", "market"],
        "counts": {"US": len(us), "HK": len(hk), "CN": len(cn)},
        "stale": bool(failed_markets),
        "failedMarkets": failed_markets,
        "lastError": ("部分市场名单刷新失败（已沿用旧缓存）：" + ", ".join(failed_markets)) if failed_markets else None,
        "aliases": aliases,
        "t2s": compact_t2s(),
        "rows": all_rows,
    }
    # SEC EDGAR：同步生成美股代码 -> CIK 对照表 data/sec_cik.json（并发全量流程中由 build_sec.py 负责时可设 SKIP_SEC_CIK=1 跳过）
    if not os.environ.get("SKIP_SEC_CIK"):
        try:
            sys.path.insert(0, HERE)
            import build_sec
            build_sec.build_cik()
        except Exception as e:
            log("SEC CIK map update skipped:", e)

    atomic_write_json(OUT, out, separators=(",", ":"))
    log("wrote", OUT, "US=%d HK=%d CN=%d size=%.0f KB" % (len(us), len(hk), len(cn), os.path.getsize(OUT) / 1024))
    return 0


if __name__ == "__main__":
    sys.exit(main())
