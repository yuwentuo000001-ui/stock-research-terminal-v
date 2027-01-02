#!/usr/bin/env python3
"""后端 P1 回归单元测试：覆盖压缩解压、无变更跳过、翻译校验、XBRL 去重、FOMC/CPI/NFP/PCE 解析与财报归档。"""
import io
import os
import sys
import unittest
import zipfile
import zlib
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS_DIR = os.path.join(ROOT, "scripts")
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import _common
import build_earnings_archive
import build_status
import sec_xbrl
import translate_news
import update_cn_screener
import update_cpi
import update_fomc
import update_nfp
import update_pce


class _FakeResponse:
    def __init__(self, payload: bytes, encoding: str = "", status: int = 200):
        self._payload = payload
        self.headers = {"Content-Encoding": encoding} if encoding else {}
        self.status = status

    def read(self, _n=-1):
        return self._payload

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


class TestBackendP1(unittest.TestCase):
    def test_common_deflate_decompression(self):
        raw = b'{"ok":true,"msg":"hello deflate"}'
        # 标准 zlib-wrapped deflate
        z_std = zlib.compress(raw)
        with mock.patch("urllib.request.urlopen", return_value=_FakeResponse(z_std, "deflate")):
            st, body = _common.http_get_bytes("https://example.com/std", tries=1)
        self.assertEqual(st, 200)
        self.assertEqual(body, raw)

        # 裸 deflate（无 zlib 头）
        comp = zlib.compressobj(wbits=-zlib.MAX_WBITS)
        z_raw = comp.compress(raw) + comp.flush()
        with mock.patch("urllib.request.urlopen", return_value=_FakeResponse(z_raw, "deflate")):
            st2, body2 = _common.http_get_bytes("https://example.com/raw", tries=1)
        self.assertEqual(st2, 200)
        self.assertEqual(body2, raw)

    def test_build_status_has_meaningful_change(self):
        prev = {
            "updatedAt": "2026-12-29T01:00:00Z",
            "staleNames": [],
            "sources": [{"id": "stocks", "stale": False, "updatedAt": "2026-12-29T01:00:00Z"}],
        }
        same_but_newer_ts = {
            "updatedAt": "2026-12-29T02:00:00Z",
            "staleNames": [],
            "sources": [{"id": "stocks", "stale": False, "updatedAt": "2026-12-29T01:00:00Z"}],
        }
        changed = {
            "updatedAt": "2026-12-29T02:00:00Z",
            "staleNames": ["CPI"],
            "sources": [{"id": "stocks", "stale": True, "updatedAt": "2026-12-29T01:00:00Z"}],
        }
        self.assertFalse(build_status.has_meaningful_change(prev, same_but_newer_ts))
        self.assertTrue(build_status.has_meaningful_change(prev, changed))
        self.assertTrue(build_status.has_meaningful_change(None, same_but_newer_ts))

    def test_translate_news_10k_and_email_isolation_and_transient(self):
        # 10K 不应被误截为 "0K"
        ok, reasons = translate_news.verify_translation(
            "Nvidia files annual 10K report with SEC",
            "英伟达向 SEC 提交 10K 年度报告",
        )
        self.assertTrue(ok, f"expected ok, got reasons={reasons}")

        # translate_mymemory 不应从 SEC_USER_AGENT 泄露邮箱，仅读取 MYMEMORY_EMAIL
        captured = {}
        with mock.patch.dict(os.environ, {"SEC_USER_AGENT": "App (secret@corp.example)", "MYMEMORY_EMAIL": ""}, clear=False), \
             mock.patch.object(translate_news, "_MYMEMORY_DISABLED", False), \
             mock.patch.object(translate_news, "_http_get_json", side_effect=lambda u, timeout=12: (captured.setdefault("url", u), (200, {"responseStatus": 200, "responseData": {"translatedText": "测试"}}))[1]):
            translate_news.translate_mymemory("Nvidia earnings beat")
        self.assertNotIn("secret@corp.example", captured.get("url", ""))

        # 瞬时错误（transient=True）不应累加永久 failCount
        cache = {}
        item = {"title": "Nvidia announces new GPU architecture", "summary": ""}
        with mock.patch.object(
            translate_news,
            "cross_translate_text",
            return_value={"zh": None, "verified": False, "crossChecked": False, "engines": [], "reasons": ["rate_limit"], "transient": True},
        ):
            translate_news.translate_news_item(item, cache)
        entry = cache.get("Nvidia announces new GPU architecture", {})
        self.assertEqual(entry.get("failCount", 0), 0)

    def test_sec_xbrl_priority_and_deterministic_form(self):
        # 同 end、同 filed 下，_collect 按低→高优先级分配 _rank，因此高 _rank（高优先级 tag）应覆盖低 _rank
        low_prio = {"start": "2026-01-01", "end": "2026-03-31", "val": 100.0, "filed": "2026-05-01", "form": "10-Q", "dur": 89, "_rank": 0}
        high_prio = {"start": "2026-01-02", "end": "2026-03-31", "val": 120.0, "filed": "2026-05-01", "form": "10-Q", "dur": 88, "_rank": 5}
        series = {"vals": {("2026-01-01", "2026-03-31"): low_prio, ("2026-01-02", "2026-03-31"): high_prio}}
        q_map, _a_map = sec_xbrl._duration_periods(series, derive=False)
        self.assertEqual(q_map["2026-03-31"]["val"], 120.0)

    def test_fomc_abbreviated_month_and_percentage_points(self):
        self.assertEqual(update_fomc.MONTHS.get("Jan"), 1)
        self.assertEqual(update_fomc.MONTHS.get("Sept"), 9)
        html_stmt = (
            '<div id="article">\n<h3>Federal Reserve issues FOMC statement</h3>\n'
            '<p>For release at 2:00 p.m. EDT</p>\n'
            '<p>In support of its goals, the Committee decided to lower the target range for the federal funds rate '
            'by 1/2 percentage points, to 4-1/4 to 4-1/2 percent.</p>\n'
            '<p>Voting for the monetary policy action were Jerome H. Powell, Chair; John C. Williams, Vice Chair.</p></div>'
        )
        parsed = update_fomc.parse_statement(html_stmt)
        self.assertEqual(parsed["low"], 4.25)
        self.assertEqual(parsed["high"], 4.5)
        self.assertEqual(parsed["action"], "cut")
        self.assertEqual(parsed["changeBp"], -50)

    def test_earnings_archive_zero_margin_53week_and_sk_rss(self):
        self.assertEqual(build_earnings_archive.fmt_margin(0.0), "0.0%")
        self.assertEqual(build_earnings_archive.fmt_margin(None), "—")

        # 52/53 周跨年（2026-01-03 vs 2024-12-28，间隔 371 天，跨越了两个日历年）
        x_obj = {
            "q": [
                ["2026-01-03", "2025-10-05", 5000, 1000, 1.5, 1200, 8000, "10-Q", "2026-02-01", False],
                ["2024-12-28", "2024-09-29", 4000, 800, 1.2, 900, 7000, "10-Q", "2025-02-01", False],
            ]
        }
        prev = build_earnings_archive.xbrl_prev_year(x_obj, "2026-01-03", "q")
        self.assertIsNotNone(prev)
        self.assertEqual(prev[0], "2024-12-28")

        # SK hynix RSS <item> 标题应被保留，不被裸 <link> 抢占
        rss = (
            b"<rss><channel>"
            b"<item><title>SK hynix Announces Q4 2026 Financial Results</title>"
            b"<link>https://news.skhynix.com/q4-2026-financial-results/</link></item>"
            b"</channel></rss>"
        )
        build_earnings_archive._SK_NEWSROOM_CACHE.clear()
        with mock.patch("urllib.request.urlopen", return_value=_FakeResponse(rss)):
            posts = build_earnings_archive.fetch_sk_newsroom_posts(online=True)
        self.assertEqual(len(posts), 1)
        self.assertEqual(posts[0][1], "SK hynix Announces Q4 2026 Financial Results")

    def test_cpi_nfp_parse_schedule_resilient_to_bad_dates(self):
        bad_cpi = "<tr><td>January 2026</td><td>NotAMonth 99, 2026</td><td>08:30 AM</td></tr>"
        self.assertEqual(update_cpi.parse_schedule(bad_cpi), {})
        bad_nfp = "<tr><td>January 2026</td><td>Feb 31, 2026</td><td>08:30 AM</td></tr>"
        self.assertEqual(update_nfp.parse_schedule(bad_nfp), {})

    def test_pce_xlsx_missing_r_attr_and_missing_line_row(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr(
                "xl/workbook.xml",
                '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
                'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
                '<sheets><sheet name="T20804-M" sheetId="1" r:id="rId1"/></sheets></workbook>',
            )
            zf.writestr(
                "xl/_rels/workbook.xml.rels",
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
            )
            zf.writestr(
                "xl/worksheets/sheet1.xml",
                '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
                '<row><c t="inlineStr"><is><t>NoLineHeader</t></is></c><c><v>123</v></c></row>'
                '</sheetData></worksheet>',
            )
        blob = buf.getvalue()
        rows = update_pce.read_xlsx_sheet(blob, "T20804-M")
        self.assertEqual(rows, [["NoLineHeader", "123"]])
        with self.assertRaises(ValueError):
            update_pce.table_series(blob, "T20804-M", {"headline": "DPCERG"})

    def test_update_cn_screener_helpers(self):
        self.assertEqual(update_cn_screener.num_or_none(123.5), 123.5)
        self.assertEqual(update_cn_screener.num_or_none("456"), 456.0)
        self.assertIsNone(update_cn_screener.num_or_none(True))
        self.assertIsNone(update_cn_screener.num_or_none(float("nan")))
        self.assertIsNone(update_cn_screener.num_or_none(None))
        self.assertEqual(update_cn_screener.clean_date("2026-03-21 00:00:00"), "2026-03-21")
        self.assertEqual(update_cn_screener.clean_date("invalid"), "")
        self.assertTrue(update_cn_screener.is_financial_industry("银行Ⅱ"))
        self.assertTrue(update_cn_screener.is_financial_industry("证券Ⅱ"))
        self.assertFalse(update_cn_screener.is_financial_industry("电池"))

    def test_build_status_includes_hk_screener_and_update_data_skips_unused_shards(self):
        import json
        import tempfile
        from pathlib import Path
        import update_data

        keys = [k for k, _, _, _ in build_status.SOURCES]
        self.assertIn("hk_screener", keys)

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            core_path = root / "sec_xbrl_core.json"
            shard_dir = root / "sec_xbrl_shards"
            shard_dir.mkdir()
            core_path.write_text(
                json.dumps({"tickers": {"NVDA": "0001045810"}, "ciks": {"0001045810": {"n": "NVIDIA"}}}),
                encoding="utf-8",
            )
            (shard_dir / "A.json").write_text(
                json.dumps({"tickers": {"AAPL": "0000320193"}, "ciks": {"0000320193": {"n": "Apple"}}}),
                encoding="utf-8",
            )
            (shard_dir / "M.json").write_text(
                json.dumps({"tickers": {"MSFT": "0000789019"}, "ciks": {"0000789019": {"n": "Microsoft"}}}),
                encoding="utf-8",
            )

            loaded_paths = []
            orig_load = update_data.load_json

            def spy_load(p, default=None):
                loaded_paths.append(Path(p).name)
                return orig_load(p, default)

            with mock.patch.object(update_data, "SEC_XBRL_CORE_PATH", core_path), \
                 mock.patch.object(update_data, "SEC_XBRL_SHARD_DIR", shard_dir), \
                 mock.patch.object(update_data, "load_json", side_effect=spy_load):
                # 1. 追踪美股全部已在 core 中 + 港/A 股被忽略 -> 零分片读取
                loaded_paths.clear()
                res1 = update_data.load_sec_xbrl_for_tracked(["NVDA", "0700.HK", "600519.SS"])
                self.assertEqual(loaded_paths, ["sec_xbrl_core.json"])
                self.assertIn("0001045810", res1["ciks"])
                self.assertNotIn("0000320193", res1["ciks"])

                # 2. 缺失 AAPL 时仅补读 A.json，不扫描 M.json
                loaded_paths.clear()
                res2 = update_data.load_sec_xbrl_for_tracked(["NVDA", "AAPL"])
                self.assertEqual(loaded_paths, ["sec_xbrl_core.json", "A.json"])
                self.assertIn("0000320193", res2["ciks"])
                self.assertNotIn("0000789019", res2["ciks"])

    def test_pce_validate_schedule_rows_rejects_wayback_shift_and_weekends(self):
        import datetime as dt

        # 合法 2027 日程（周四发布，ref 覆盖 2026-12 与 2027-01）应通过
        good = [
            {"releaseDate": dt.date(2027, 1, 28), "refs": [(2026, 12)]},
            {"releaseDate": dt.date(2027, 2, 25), "refs": [(2027, 1)]},
        ]
        ok, _ = update_pce.validate_schedule_rows(good, 2027)
        self.assertTrue(ok)

        # Wayback 回退去年旧日程（所有 refs 最大年份仅 2027，却被套进 2028）：必须拦截
        wayback_stale = [
            {"releaseDate": dt.date(2028, 1, 28), "refs": [(2026, 12)]},
            {"releaseDate": dt.date(2028, 12, 22), "refs": [(2027, 11)]},
        ]
        ok_stale, reason_stale = update_pce.validate_schedule_rows(wayback_stale, 2028)
        self.assertFalse(ok_stale)
        self.assertIn("2027", reason_stale)

        # 周末发布日（2028-04-29 为周六）：必须拦截
        weekend = [{"releaseDate": dt.date(2028, 4, 29), "refs": [(2028, 3)]}]
        ok_wknd, reason_wknd = update_pce.validate_schedule_rows(weekend, 2028)
        self.assertFalse(ok_wknd)
        self.assertIn("周末", reason_wknd)


if __name__ == "__main__":
    unittest.main()
