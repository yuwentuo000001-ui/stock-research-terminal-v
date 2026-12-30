#!/usr/bin/env python3
"""后端核心逻辑与 P0 边界回归测试（兼容 python3 -m unittest 与 pytest）。"""
import datetime as dt
import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS = os.path.join(ROOT, "scripts")
if SCRIPTS not in sys.path:
    sys.path.insert(0, SCRIPTS)

import _common
import build_earnings_archive
import build_sec
import update_cpi
import update_nfp


class TestDumpStocks(unittest.TestCase):
    def test_empty_ohlcv_does_not_swallow_following_stock(self):
        payload = {
            "updatedAt": "2026-12-30T00:00:00Z",
            "stocks": [
                {
                    "ticker": "EMPTY",
                    "name": "空K线测试",
                    "price": 10.5,
                    "ohlcv": [],
                },
                {
                    "ticker": "NVDA",
                    "name": "英伟达",
                    "price": 150.25,
                    "ohlcv": [
                        ["2026-12-28", 148.0, 151.0, 147.5, 150.0, 1000000],
                        ["2026-12-29", 150.0, 152.0, 149.0, 150.25, 1200000],
                    ],
                },
                {
                    "ticker": "TAIL",
                    "name": "尾部空K线",
                    "price": 20.0,
                    "ohlcv": [],
                },
            ],
        }
        dumped = _common.dump_stocks(payload)
        parsed = json.loads(dumped)
        self.assertEqual([s["ticker"] for s in parsed["stocks"]], ["EMPTY", "NVDA", "TAIL"])
        self.assertEqual(parsed["stocks"][0]["ohlcv"], [])
        self.assertEqual(len(parsed["stocks"][1]["ohlcv"]), 2)
        self.assertEqual(parsed["stocks"][1]["price"], 150.25)
        self.assertEqual(parsed["stocks"][2]["ohlcv"], [])
        # 非空 ohlcv 应被压成单行元素格式
        self.assertIn('        ["2026-12-28", 148.0, 151.0, 147.5, 150.0, 1000000],', dumped)


class TestBlsCrossYearCacheSkip(unittest.TestCase):
    def test_cpi_skip_bls_pages_in_early_2027_without_2028_schedule(self):
        complete_entry = {
            "status": "released",
            "headlineYoy": 2.7,
            "coreYoy": 2.6,
            "headlineMom": 0.2,
            "coreMom": 0.2,
            "summaryZh": "ok",
            "takeawaysZh": [{"topic": "核心", "text": "ok"}],
        }
        # 2027 年 1 月：缓存仅有 2026/2027，不应要求 2028
        self.assertTrue(
            update_cpi.can_skip_bls_pages(
                "2026-11", complete_entry, dt.date(2027, 1, 13), {2026, 2027}, dt.date(2027, 1, 2)
            )
        )
        # 2027 年 10 月：开始要求 2028 日程，缺失 2028 时应触发抓取
        self.assertFalse(
            update_cpi.can_skip_bls_pages(
                "2027-09", complete_entry, dt.date(2027, 11, 12), {2026, 2027}, dt.date(2027, 10, 15)
            )
        )
        # 公布日当天或之后不得跳过
        self.assertFalse(
            update_cpi.can_skip_bls_pages(
                "2026-11", complete_entry, dt.date(2027, 1, 13), {2026, 2027}, dt.date(2027, 1, 13)
            )
        )

    def test_nfp_skip_bls_pages_in_early_2027_without_2028_schedule(self):
        complete_entry = {
            "status": "released",
            "payrollChangeK": 210,
            "unemploymentRate": 4.2,
            "summaryZh": "ok",
            "takeawaysZh": [{"topic": "就业", "text": "ok"}],
        }
        self.assertTrue(
            update_nfp.can_skip_bls_pages(
                "2026-11", complete_entry, dt.date(2027, 1, 8), {2026, 2027}, dt.date(2027, 1, 2)
            )
        )
        self.assertFalse(
            update_nfp.can_skip_bls_pages(
                "2027-09", complete_entry, dt.date(2027, 11, 5), {2026, 2027}, dt.date(2027, 10, 15)
            )
        )


class TestBuildSecSplitOrderAndIntegrity(unittest.TestCase):
    def test_shards_written_before_core_and_integrity_checks_meta(self):
        with tempfile.TemporaryDirectory() as tmp:
            core_path = os.path.join(tmp, "sec_xbrl_core.json")
            shard_dir = os.path.join(tmp, "sec_xbrl_shards")
            legacy_path = os.path.join(tmp, "sec_xbrl.json")
            write_order = []
            orig_write = build_sec.write_json

            def tracked_write(path, obj):
                write_order.append(path)
                return orig_write(path, obj)

            doc = {
                "updatedAt": "2026-12-30T00:00:00Z",
                "source": "SEC EDGAR",
                "bulkEtag": '"etag-v2"',
                "bulkLastModified": "Wed, 30 Dec 2026 00:00:00 GMT",
                "fields": {},
                "ciks": {"0001045810": {"n": "NVIDIA", "q": [], "a": []}},
            }
            cik_map = {"NVDA": "0001045810"}
            with mock.patch.object(build_sec, "XBRL_CORE_OUT", core_path), \
                 mock.patch.object(build_sec, "XBRL_SHARD_DIR", shard_dir), \
                 mock.patch.object(build_sec, "XBRL_LEGACY", legacy_path), \
                 mock.patch.object(build_sec, "write_json", side_effect=tracked_write):
                build_sec.write_xbrl_split(doc, cik_map)
                # sec_xbrl_core.json 必须是最后写入的文件
                self.assertEqual(write_order[-1], core_path)
                self.assertTrue(build_sec._xbrl_shards_intact())

                # 篡改任一分片的 bulkEtag 后完整性校验必须返回 False
                shard_a = os.path.join(shard_dir, "A.json")
                with open(shard_a, encoding="utf-8") as f:
                    d = json.load(f)
                d["bulkEtag"] = '"etag-old"'
                with open(shard_a, "w", encoding="utf-8") as f:
                    json.dump(d, f)
                self.assertFalse(build_sec._xbrl_shards_intact())


class TestDeployPagesRetryScript(unittest.TestCase):
    def test_find_action_keeps_stdout_clean_on_retry(self):
        script_path = os.path.join(SCRIPTS, "deploy_pages_retry.sh")
        with open(script_path, encoding="utf-8") as f:
            src = f.read()
        # 确保错误提示已重定向到 stderr，不会污染 ACTION_DIR=$(find_action)
        self.assertIn('下载 actions/deploy-pages@$ACTION_REF 失败（第 $i 次）" >&2', src)
        res = subprocess.run(["bash", "-n", script_path], check=False, capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, res.stderr)


class TestEarningsArchiveDynamicOrder(unittest.TestCase):
    def test_tracked_order_includes_spcx_and_build_us_handles_missing_sec(self):
        order = build_earnings_archive.tracked_order()
        self.assertIn("SPCX", order)
        self.assertIsNone(build_earnings_archive.build_us("NEWCO", {"name": "NewCo"}, {}, {}, False))


if __name__ == "__main__":
    unittest.main()
