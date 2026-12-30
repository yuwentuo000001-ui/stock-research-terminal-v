#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成 data/fomc.json：美联储 FOMC 会议（2026 / 2027 全年）。

数据来源（仅 federalreserve.gov 官方页面）：
  - 会议日程：https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm
  - 每次会议的官方声明 HTML（/newsevents/pressreleases/monetaryYYYYMMDDa.htm）
所有日期、利率目标区间、调整幅度、投票结果均直接从官方页面解析；
中文核心要点为依据官方英文声明翻译整理的内容（仅对已人工核对过的声明使用，
其余声明自动生成结构化中文摘要并保留英文原文）。

仅使用 Python 标准库。下载失败时保留已有 data/fomc.json 并以 0 退出。
"""
import datetime as dt
import html
import json
import os
import re
import sys
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
if HERE not in sys.path:
    sys.path.insert(0, HERE)
from _common import (  # noqa: E402
    atomic_write_json,
    http_get_bytes,
    mark_stale_file as _mark_stale_file,
    read_json,
)

BASE = "https://www.federalreserve.gov"
CAL_URL = BASE + "/monetarypolicy/fomccalendars.htm"
OUT = os.path.join(ROOT, "data", "fomc.json")
ET = ZoneInfo("America/New_York")
BJ = ZoneInfo("Asia/Shanghai")
# 动态滚动年份（美东时区）：至少包含 2026，并始终包含当前年份与下一年
NOW_YEAR = dt.datetime.now(ET).year
YEARS = sorted(set([2026, NOW_YEAR, NOW_YEAR + 1]))
UA = "Mozilla/5.0 (compatible; stock-research-terminal; +https://github.com/yuwentuo000001-ui/stock-research-terminal-v)"

MONTHS = {m: i + 1 for i, m in enumerate(["January", "February", "March", "April", "May", "June", "July",
                                          "August", "September", "October", "November", "December"])}
MONTHS.update({"Jan": 1, "Feb": 2, "Mar": 3, "Apr": 4, "May": 5, "Jun": 6, "Jul": 7,
               "Aug": 8, "Sep": 9, "Sept": 9, "Oct": 10, "Nov": 11, "Dec": 12})
MONTH_ZH = {i + 1: "%d 月" % (i + 1) for i in range(12)}

# 人工依据官方英文声明翻译核对的中文要点（键 = 声明日期）。
ZH = {
    "2026-01-28": {
        "summary": "维持联邦基金利率目标区间 3.50%–3.75% 不变，投票 10 比 2。声明称经济活动稳健扩张，就业增长仍低，失业率出现企稳迹象，通胀仍略偏高。",
        "takeaways": [
            ["经济活动", "现有指标显示经济活动一直以稳健的步伐扩张。"],
            ["劳动力市场", "就业增长仍处于低位，失业率已出现一些企稳迹象。"],
            ["通胀", "通胀仍略偏高。经济前景的不确定性仍处于高位，委员会关注双重使命两方面的风险。"],
            ["政策指引", "在考虑进一步调整利率目标区间的幅度和时点时，委员会将仔细评估新公布的数据、不断演变的前景以及风险平衡；若出现可能妨碍实现目标的风险，将准备适时调整政策立场。"],
            ["投票情况", "10 票赞成、2 票反对：Stephen I. Miran 和 Christopher J. Waller 倾向于在本次会议上将目标区间下调 0.25 个百分点。"],
        ],
    },
    "2026-03-18": {
        "summary": "维持联邦基金利率目标区间 3.50%–3.75% 不变，投票 11 比 1；本次会议公布经济预测摘要（点阵图）。声明称经济活动稳健扩张，就业增长仍低，通胀仍略偏高，并指出中东局势对美国经济的影响存在不确定性。",
        "takeaways": [
            ["经济活动", "现有指标显示经济活动一直以稳健的步伐扩张。"],
            ["劳动力市场", "就业增长仍处于低位，近几个月失业率变化不大。"],
            ["通胀", "通胀仍略偏高。"],
            ["政策指引", "经济前景不确定性仍高，中东局势对美国经济的影响存在不确定性；委员会将仔细评估新数据、前景演变和风险平衡，以决定进一步调整的幅度和时点。"],
            ["投票情况", "11 票赞成、1 票反对：Stephen I. Miran 倾向于在本次会议上将目标区间下调 0.25 个百分点。"],
        ],
    },
    "2026-04-29": {
        "summary": "维持联邦基金利率目标区间 3.50%–3.75% 不变，投票 8 比 4。声明称经济活动稳健扩张，通胀偏高，部分反映全球能源价格近期上涨；中东局势加剧了经济前景的不确定性。",
        "takeaways": [
            ["经济活动", "近期指标显示经济活动一直以稳健的步伐扩张。"],
            ["劳动力市场", "平均而言就业增长仍处于低位，近几个月失业率变化不大。"],
            ["通胀", "通胀偏高，部分反映全球能源价格近期上涨。"],
            ["政策指引", "中东局势导致经济前景高度不确定；委员会将仔细评估新数据、前景演变和风险平衡，以决定进一步调整的幅度和时点。"],
            ["投票情况", "8 票赞成、4 票反对：Stephen I. Miran 倾向于本次下调 0.25 个百分点；Beth M. Hammack、Neel Kashkari 和 Lorie K. Logan 支持维持目标区间，但不支持此时在声明中加入宽松倾向。"],
        ],
    },
    "2026-06-17": {
        "summary": "维持联邦基金利率目标区间 3.50%–3.75% 不变，以 12 比 0 通过；本次会议公布经济预测摘要（点阵图）。声明称尽管不确定性偏高，经济活动仍稳健扩张，通胀相对 2% 目标仍偏高。",
        "takeaways": [
            ["利率决议", "委员会决定维持联邦基金利率目标区间在 3.50%–3.75%，并重申维持银行体系充足准备金的政策。"],
            ["经济活动", "尽管不确定性偏高（部分源于中东冲突），经济活动仍以稳健步伐扩张；生产率增长和资本投资强劲。"],
            ["劳动力市场", "就业增长与劳动力增长保持同步，失业率变化不大。"],
            ["通胀", "通胀相对委员会 2% 的目标仍偏高，部分反映推动能源等部分行业价格上涨的供给冲击。委员会将实现价格稳定。"],
            ["投票情况", "声明以 12 比 0 的投票通过。"],
        ],
    },
    "2026-07-29": {
        "summary": "维持联邦基金利率目标区间 3.50%–3.75% 不变，投票 9 比 3，三名反对者倾向加息 0.25 个百分点。声明称经济活动稳健扩张，通胀相对 2% 目标仍偏高。",
        "takeaways": [
            ["利率决议", "委员会决定维持联邦基金利率目标区间在 3.50%–3.75%，并继续维持银行体系充足准备金的政策。"],
            ["经济活动", "尽管不确定性偏高（部分源于中东冲突），经济活动仍以稳健步伐扩张；生产率增长和资本投资强劲。"],
            ["劳动力市场", "就业增长与劳动力增长保持同步，失业率变化不大。"],
            ["通胀", "通胀相对委员会 2% 的目标仍偏高，部分反映推动能源等部分行业价格上涨的供给冲击。委员会将实现价格稳定。"],
            ["投票情况", "9 票赞成、3 票反对：Beth M. Hammack、Neel Kashkari 和 Lorie K. Logan 倾向于在本次会议上将目标区间上调 0.25 个百分点。"],
        ],
    },
    "2026-09-16": {
        "summary": "加息 25 个基点，将联邦基金利率目标区间上调至 3.75%–4.00%，以 12 比 0 通过；本次会议公布经济预测摘要（点阵图）。声明称经济活动稳健扩张，通胀仍偏高，此次行动将支持通胀更及时地回到 2% 目标。",
        "takeaways": [
            ["利率决议", "委员会决定将联邦基金利率目标区间上调 0.25 个百分点至 3.75%–4.00%，并继续维持银行体系充足准备金的政策。"],
            ["经济活动", "经济活动以稳健步伐扩张；尽管不确定性仍偏高（部分源于地缘政治事态），国内支出保持韧性。生产率增长强劲，资本投资稳健。"],
            ["劳动力市场", "就业增长与劳动力增长保持同步，失业率变化不大。"],
            ["通胀", "通胀仍偏高。今日的政策行动将支持通胀更及时地回到委员会 2% 的目标。委员会将实现价格稳定。"],
            ["投票情况", "声明以 12 比 0 的投票通过。"],
        ],
    },
    "2026-10-28": {
        "summary": "维持联邦基金利率目标区间 3.75%–4.00% 不变，投票 10 比 2，两名反对者倾向加息 0.25 个百分点。声明称经济活动以强劲步伐扩张，通胀仍偏高。",
        "takeaways": [
            ["利率决议", "委员会决定维持联邦基金利率目标区间在 3.75%–4.00%，并继续维持银行体系充足准备金的政策。"],
            ["经济活动", "经济活动以强劲步伐扩张；尽管不确定性仍偏高（部分源于地缘政治事态），国内支出保持韧性。生产率增长强劲，资本投资稳健。"],
            ["劳动力市场", "就业增长与劳动力增长保持同步，失业率变化不大。"],
            ["通胀", "通胀仍偏高。积累更多信息将帮助委员会确定适当的政策立场，以确保通胀及时回到 2% 的目标。委员会将实现价格稳定。"],
            ["投票情况", "10 票赞成、2 票反对：Lisa D. Cook 和 Beth M. Hammack 倾向于在本次会议上将目标区间上调 0.25 个百分点。"],
        ],
    },
    "2026-12-09": {
        "summary": "加息 25 个基点，将联邦基金利率目标区间上调至 4.00%–4.25%，以 12 比 0 通过；本次会议公布经济预测摘要（点阵图）。声明称经济活动以强劲步伐扩张，通胀仍偏高，此次行动将有助于支持通胀及时回到 2% 目标。",
        "takeaways": [
            ["利率决议", "委员会决定将联邦基金利率目标区间上调 0.25 个百分点至 4.00%–4.25%，并继续维持银行体系充足准备金的政策。"],
            ["经济活动", "经济活动以强劲步伐扩张；尽管不确定性仍偏高（部分源于地缘政治事态），国内支出保持韧性。生产率增长强劲，资本投资稳健。"],
            ["劳动力市场", "就业增长与劳动力增长保持同步，失业率变化不大。"],
            ["通胀", "通胀仍偏高。今日的政策行动将有助于支持通胀及时回到 2% 的目标。委员会将实现价格稳定。"],
            ["投票情况", "声明以 12 比 0 的投票通过。"],
        ],
    },
}


def fetch(url):
    _, raw = http_get_bytes(url, headers={"User-Agent": UA, "Accept": "text/html"}, timeout=40, tries=3, backoff=1.5)
    return raw.decode("utf-8", "replace")


def text_of(fragment):
    fragment = re.sub(r"<script.*?<\/script>|<style.*?</style>", "", fragment, flags=re.S)
    fragment = re.sub(r"<br\s*/?>|</p>|</div>|</li>", "\n", fragment)
    fragment = re.sub(r"<[^>]+>", "", fragment)
    fragment = html.unescape(fragment).replace("\xa0", " ").replace("\u202f", " ").replace("\u2009", " ").replace("\u2011", "-").replace("\u2013", "-").replace("\u2014", "-")
    fragment = re.sub(r"[ \t\r]+", " ", fragment)
    return re.sub(r"\n\s*\n+", "\n", fragment).strip()


def abs_url(href):
    if not href:
        return None
    if href.startswith("http"):
        return href
    return BASE + href


def parse_calendar(page):
    """返回 {year: [ {month, dateText, sep, statementUrl, pressUrl, sepUrl, minutesUrl, minutesReleased} ]}"""
    out = {}
    heads = [(m.start(), int(m.group(1))) for m in re.finditer(r"<h4><a id=\"\d+\">(\d{4}) FOMC Meetings</a></h4>", page)]
    for idx, (pos, year) in enumerate(heads):
        end = heads[idx + 1][0] if idx + 1 < len(heads) else len(page)
        seg = page[pos:end]
        meetings = []
        blocks = re.split(r"(?=<div class=\"(?:fomc-meeting--shaded )?row fomc-meeting\")", seg)[1:]
        for b in blocks:
            mm = re.search(r"fomc-meeting__month[^>]*><strong>([^<]+)</strong>", b)
            dd = re.search(r"fomc-meeting__date[^>]*>([^<]+)<", b)
            if not mm or not dd:
                continue
            month_txt = mm.group(1).strip()
            date_txt = html.unescape(dd.group(1)).strip()
            if "notation" in date_txt.lower():
                continue
            links = re.findall(r"<a href=\"([^\"]+)\"[^>]*>([^<]*)</a>", b)
            st = press = sep = minutes = None
            for href, label in links:
                if re.search(r"/newsevents/pressreleases/monetary\d{8}a\.htm$", href):
                    st = href
                elif "pressconf" in href or "presconf" in href:
                    press = href
                elif "fomcprojtabl" in href and href.endswith(".htm"):
                    sep = href
                elif "fomcminutes" in href and href.endswith(".htm"):
                    minutes = href
            rel = re.search(r"\(Released ([^)]+)\)", b)
            meetings.append({
                "monthText": month_txt,
                "dateText": date_txt,
                "sep": "*" in date_txt or bool(sep),
                "statementPath": st,
                "pressPath": press,
                "sepPath": sep,
                "minutesPath": minutes,
                "minutesReleased": rel.group(1).strip() if rel else None,
            })
        out[year] = meetings
    return out


def meeting_dates(year, month_text, date_text):
    """'January' + '27-28' -> (start_date, end_date)。支持跨月 '31-1' 与 'Jan/Feb'。"""
    months = [MONTHS[m.strip()] for m in month_text.split("/") if m.strip() in MONTHS]
    if not months:
        raise ValueError("unknown month " + month_text)
    nums = [int(x) for x in re.findall(r"\d+", date_text)]
    if not nums:
        raise ValueError("unknown date " + date_text)
    d1, d2 = nums[0], nums[-1]
    m1 = months[0]
    m2 = months[-1] if len(months) > 1 else (m1 if d2 >= d1 else m1 + 1)
    y2 = year + (1 if m2 > 12 else 0)
    m2 = m2 - 12 if m2 > 12 else m2
    return dt.date(year, m1, d1), dt.date(y2, m2, d2)


def beijing_announce(decision_day):
    """决议日美东 14:00 对应的北京时间。"""
    t = dt.datetime(decision_day.year, decision_day.month, decision_day.day, 14, 0, tzinfo=ET)
    b = t.astimezone(BJ)
    tzname = t.tzname()  # EDT / EST
    return {
        "beijingDate": b.strftime("%Y-%m-%d"),
        "beijingTime": b.strftime("%H:%M"),
        "beijingIso": b.isoformat(),
        "usTimeZone": tzname,
        "utcOffsetHours": int(t.utcoffset().total_seconds() // 3600),
    }


def frac_to_float(s):
    s = s.strip().replace("\u2011", "-")
    m = re.match(r"^(\d+)(?:-(\d+)/(\d+))?$", s)
    if not m:
        m2 = re.match(r"^(\d+)/(\d+)$", s)
        if m2:
            return int(m2.group(1)) / int(m2.group(2))
        return None
    v = float(m.group(1))
    if m.group(2):
        v += float(m.group(2)) / float(m.group(3))
    return v


def fmt_pct(v):
    return "%.2f%%" % v


NUM = r"(\d+-\d+/\d+|\d+/\d+|\d+)"


def parse_statement(page):
    i = page.find('id="article"')
    seg = page[i:] if i >= 0 else page
    txt = text_of(seg)
    lines = [l.strip() for l in txt.split("\n") if l.strip() and l.strip() not in ("Share", "-->")]
    # 正文：从标题之后到 "For media inquiries"
    body = []
    started = False
    for l in lines:
        if not started:
            if l.startswith("Federal Reserve issues FOMC statement"):
                started = True
            continue
        if l.startswith("For release at"):
            continue
        if l.startswith("For media inquiries"):
            break
        body.append(l)
    release = None
    m = re.search(r"For release at ([^\n]+)", txt)
    if m:
        release = m.group(1).strip()
    date_line = None
    for l in lines:
        if re.match(r"^[A-Z][a-z]+ \d{1,2}, \d{4}$", l):
            date_line = l
            break
    full = "\n\n".join(body)
    res = {"releaseTime": release, "statementDateText": date_line, "paragraphs": body, "text": full}

    # 投票：投票段落总是声明的最后一段
    vote = None
    dissent_txt = None
    vpara = ""
    for para in body:
        if "Voting for the monetary policy action" in para or "Voting against" in para:
            vpara = para
    m = re.search(r"by an? ([\d]+)\s*-\s*([\d]+) vote", full)
    if m:
        vote = {"for": int(m.group(1)), "against": int(m.group(2)), "text": "%s-%s" % (m.group(1), m.group(2))}
    elif vpara:
        def cnt(t):
            t = t.strip().rstrip(".")
            if not t:
                return 0
            groups = [g for g in re.split(r";\s*(?:and\s+)?", t) if g.strip()]
            n = 0
            for g in groups:
                names = g.split(", who")[0]
                names = re.sub(r",\s*(Chair|Vice Chair)\b", "", names)
                n += len([x for x in re.split(r",\s*(?:and\s+)?|\s+and\s+", names) if x.strip()])
            return n
        mf = re.search(r"Voting for the monetary policy action (?:was|were)\s+(.*?)(?:\.\s*Voting against|$)", vpara, re.S)
        ma = re.search(r"Voting against th(?:is action|e monetary policy action) (?:was|were)\s+(.*)$", vpara, re.S)
        if mf:
            f_ = cnt(mf.group(1))
            a_ = cnt(ma.group(1)) if ma else 0
            vote = {"for": f_, "against": a_, "text": "%d-%d" % (f_, a_)}
    if vpara:
        ma = re.search(r"Voting against th(?:is action|e monetary policy action) (?:was|were)\s+(.*)$", vpara, re.S)
        if ma:
            dissent_txt = ma.group(1).strip()
    res["vote"] = vote
    res["dissentText"] = dissent_txt

    # 决议
    action, change_bp, lo, hi = None, None, None, None
    m = re.search(r"decided to (raise|lower) the target range for the federal funds rate by " + NUM + r" percentage points?,? to " + NUM + r" to " + NUM + r" percent", full)
    if m:
        action = "hike" if m.group(1) == "raise" else "cut"
        ch = frac_to_float(m.group(2))
        change_bp = int(round(ch * 100)) * (1 if action == "hike" else -1)
        lo, hi = frac_to_float(m.group(3)), frac_to_float(m.group(4))
    else:
        m = re.search(r"decided to maintain the target range for the federal funds rate at " + NUM + r" to " + NUM + r" percent", full)
        if m:
            action, change_bp = "hold", 0
            lo, hi = frac_to_float(m.group(1)), frac_to_float(m.group(2))
    res.update({"action": action, "changeBp": change_bp, "low": lo, "high": hi})
    return res


def auto_zh(p):
    act = {"hike": "加息", "cut": "降息", "hold": "维持利率不变"}.get(p["action"], "利率决议")
    rng = "%s–%s" % (fmt_pct(p["low"]), fmt_pct(p["high"])) if p["low"] is not None else "—"
    s = "美联储%s" % act
    if p["action"] in ("hike", "cut") and p["changeBp"]:
        s += " %d 个基点" % abs(p["changeBp"])
    s += "，目标区间为 %s" % rng
    if p["vote"]:
        s += "，投票 %s 比 %s" % (p["vote"]["for"], p["vote"]["against"])
    s += "。详细内容请查看英文原件。"
    tk = [["利率决议", s]]
    if p.get("dissentText"):
        tk.append(["反对票（英文原文）", p["dissentText"]])
    return {"summary": s, "takeaways": tk, "auto": True}


def mark_stale_file(err_msg):
    _mark_stale_file(OUT, err_msg, indent=1)


def main():
    today = dt.datetime.now(ET).date()
    try:
        cal = parse_calendar(fetch(CAL_URL))
    except Exception as e:  # noqa
        print("下载或解析 FOMC 日历失败：%s" % e)
        if os.path.exists(OUT):
            mark_stale_file("FOMC 日历抓取失败：%s" % e)
            print("保留已有 data/fomc.json（已标记 stale）")
            return 0
        return 1
    old = {}
    if os.path.exists(OUT):
        old_doc = read_json(OUT, {})
        old = {m["id"]: m for m in (old_doc.get("meetings") if isinstance(old_doc, dict) else []) if isinstance(m, dict) and "id" in m}

    meetings = []
    seen_ids = set()
    stale_stmts = []
    for y in YEARS:
        year_rows = cal.get(y, [])
        if len(year_rows) < 8:
            print("警告：%d 年只解析到 %d 次会议" % (y, len(year_rows)))
        for c in year_rows:
            try:
                start, end = meeting_dates(y, c["monthText"], c["dateText"])
            except Exception as e:
                print("警告：跳过无法解析的 FOMC 会议日期 %s %s %s：%s" % (y, c.get("monthText"), c.get("dateText"), e))
                stale_stmts.append("%d年日期解析异常" % y)
                continue
            mid = "fomc-" + end.strftime("%Y%m%d")
            seen_ids.add(mid)
            bj = beijing_announce(end)
            item = {
                "id": mid,
                "year": y,
                "monthLabel": "%d 月" % end.month,
                "startDate": start.isoformat(),
                "endDate": end.isoformat(),
                "usDateText": "%d 年 %d 月 %d–%d 日" % (y, start.month, start.day, end.day) if start.month == end.month else "%d 年 %d 月 %d 日–%d 月 %d 日" % (y, start.month, start.day, end.month, end.day),
                "decisionDate": end.isoformat(),
                "beijing": bj,
                "sep": bool(c["sep"]),
                "pressConferenceUrl": abs_url(c["pressPath"]),
                "sepUrl": abs_url(c["sepPath"]),
                "minutesUrl": abs_url(c["minutesPath"]),
                "minutesReleased": c["minutesReleased"],
            }
            stmt_url = abs_url(c["statementPath"])
            o_prev = old.get(mid)
            if (
                stmt_url
                and end <= today
                and (today - end).days > 14
                and isinstance(o_prev, dict)
                and o_prev.get("status") == "held"
                and not o_prev.get("stale")
                and o_prev.get("statementEn")
                and o_prev.get("targetRange")
            ):
                reused = dict(o_prev)
                # 同步最新日程中的纪要/SEP/发布会链接（历史声明本身不可变）
                for k_sync in ("pressConferenceUrl", "sepUrl", "minutesUrl", "minutesReleased", "sep"):
                    if item.get(k_sync) is not None:
                        reused[k_sync] = item[k_sync]
                meetings.append(reused)
                continue
            parsed = None
            fetch_err = None
            if stmt_url and end <= today:
                try:
                    parsed = parse_statement(fetch(stmt_url))
                except Exception as e:  # noqa
                    fetch_err = str(e)
                    print("声明下载失败 %s: %s" % (stmt_url, e))
                    parsed = None
            if parsed and parsed.get("action"):
                target_range = "%s–%s" % (fmt_pct(parsed["low"]), fmt_pct(parsed["high"]))
                curated_zh = ZH.get(end.isoformat())
                zh = None
                if curated_zh:
                    # [FIX-B5] 运行期一致性守卫：核对手工 ZH 摘要包含实时解析的利率区间与投票比，漂移时自动降级 auto_zh
                    sum_norm = str(curated_zh.get("summary") or "").replace("-", "–")
                    range_ok = target_range in sum_norm
                    vote = parsed.get("vote")
                    vote_ok = (not vote) or ("%d 比 %d" % (vote["for"], vote["against"]) in sum_norm)
                    if range_ok and vote_ok:
                        zh = curated_zh
                    else:
                        print("警告：%s 手工 ZH 摘要与官方解析结果不一致（目标区间=%s，投票=%s），自动改用 auto_zh" % (end.isoformat(), target_range, vote and vote.get("text")))
                if not zh:
                    zh = auto_zh(parsed)
                item.update({
                    "status": "held",
                    "statementUrl": stmt_url,
                    "implementationNoteUrl": stmt_url.replace("a.htm", "a1.htm"),
                    "releaseTimeEt": parsed.get("releaseTime"),
                    "action": parsed["action"],
                    "changeBp": parsed["changeBp"],
                    "targetLow": parsed["low"],
                    "targetHigh": parsed["high"],
                    "targetRange": target_range,
                    "vote": parsed["vote"],
                    "dissentEn": parsed.get("dissentText"),
                    "summaryZh": zh["summary"],
                    "takeawaysZh": [{"topic": t[0], "text": t[1]} for t in zh["takeaways"]],
                    "zhAuto": bool(zh.get("auto")),
                    "statementEn": parsed["paragraphs"],
                })
            # [FIX-B3] 原先条件要求 stmt_url and end <= today 才保留旧 held 记录，若官网日程临时缺声明链接或解析失败，
            # 会将已召开会议降级回 upcoming（"暂时未开启会议"）；改为只要旧缓存为 held 即强制保留并标记 stale
            elif old.get(mid, {}).get("status") == "held":
                item = dict(old[mid])
                item["stale"] = True
                item["lastError"] = (
                    "本次美联储官方声明抓取/解析失败（%s），沿用历史缓存" % fetch_err
                    if fetch_err
                    else "本次美联储官方日程缺少声明链接或解析异常，沿用历史缓存"
                )
                stale_stmts.append(mid)
            else:
                item.update({"status": "upcoming", "content": "暂时未开启会议", "statementUrl": None})
            meetings.append(item)

    # 若官网某年日程解析残缺，回填旧缓存中缺失的会议并标记 stale，避免残缺列表覆盖旧数据
    for mid0, o0 in old.items():
        if mid0 in seen_ids or not isinstance(o0, dict):
            continue
        if o0.get("year") in YEARS:
            back = dict(o0)
            back["stale"] = True
            meetings.append(back)
            seen_ids.add(mid0)
            stale_stmts.append(mid0)
    meetings.sort(key=lambda m: m.get("decisionDate") or "")

    held = [m for m in meetings if m["status"] == "held"]
    upcoming = [m for m in meetings if m["status"] == "upcoming"]
    held.sort(key=lambda m: m["decisionDate"])
    nxt = sorted(upcoming, key=lambda m: m["decisionDate"])
    now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
    data = {
        "updatedAt": now.isoformat().replace("+00:00", "Z"),
        "sourceUrl": CAL_URL,
        "stale": bool(stale_stmts),
        "lastError": ("部分会议声明本次抓取失败，已沿用缓存：" + ", ".join(stale_stmts)) if stale_stmts else None,
        "dataAsOf": dt.datetime.now(BJ).date().isoformat(),
        "currentTargetRange": held[-1]["targetRange"] if held else None,
        "currentTargetLow": held[-1]["targetLow"] if held else None,
        "currentTargetHigh": held[-1]["targetHigh"] if held else None,
        "lastHeldMeetingId": held[-1]["id"] if held else None,
        "nextMeetingId": nxt[0]["id"] if nxt else None,
        "years": YEARS,
        "counts": {str(y): len([m for m in meetings if m["year"] == y]) for y in YEARS},
        "meetings": meetings,
    }
    if not held:
        print("没有解析到任何已召开会议，保留旧文件")
        if os.path.exists(OUT):
            mark_stale_file("本次未解析到任何已召开 FOMC 会议")
            return 0
        return 1
    atomic_write_json(OUT, data, indent=1)
    print("已写入 %s：%s；当前目标区间 %s；下次会议 %s" % (OUT, data["counts"], data["currentTargetRange"], data["nextMeetingId"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
