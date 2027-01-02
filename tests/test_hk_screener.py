import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import update_hk_screener as uhk  # noqa: E402


class TestHkScreenerBuilder(unittest.TestCase):
    def test_hk_code5_normalization(self):
        self.assertEqual(uhk.hk_code5("0700.HK"), "00700")
        self.assertEqual(uhk.hk_code5("5.hk"), "00005")
        self.assertEqual(uhk.hk_code5("9988.HK"), "09988")
        self.assertEqual(uhk.hk_code5("NVDA"), "")

    def test_build_hk_rows_capex_fcf_and_financial_gm_guard(self):
        hk_items = [
            ("0700.HK", "00700", "HKEX"),
            ("0005.HK", "00005", "HKEX"),
            ("9988.HK", "09988", "HKEX"),
        ]
        main_rows = [
            {
                "SECURITY_CODE": "00700",
                "REPORT_DATE": "2025-12-31 00:00:00",
                "ORG_TYPE": "一般企业",
                "OPERATE_INCOME": 751766000000,
                "OPERATE_INCOME_SQ": 660257000000,
                "HOLDER_PROFIT": 224842000000,
                "GROSS_PROFIT_RATIO": 56.21,
                "NET_PROFIT_RATIO": 30.57,
                "ROE_AVG": 21.1,
                "NETCASH_OPERATE": 303052000000,
                "END_CASH": 141041000000,
                "TOTAL_ASSETS": 2038986000000,
                "TOTAL_LIABILITIES": 797921000000,
                "TOTAL_PARENT_EQUITY": 1154152000000,
                "DEBT_ASSET_RATIO": 39.13,
                "DPS_HKD": 5.3,
                "DIVIDEND_RATE": 1.51,
            },
            {
                "SECURITY_CODE": "00700",
                "REPORT_DATE": "2024-12-31 00:00:00",
                "ORG_TYPE": "一般企业",
                "OPERATE_INCOME": 660257000000,
                "NETCASH_OPERATE": 258500000000,
            },
            {
                "SECURITY_CODE": "00005",
                "REPORT_DATE": "2025-12-31 00:00:00",
                "ORG_TYPE": "银行",
                "OPERATE_INCOME": 452823411200,
                "OPERATE_INCOME_SQ": 448843696000,
                "HOLDER_PROFIT": 148321737600,
                "GROSS_PROFIT_RATIO": 88.0,  # 银行应强制置空毛利率
                "NET_PROFIT_RATIO": 35.9,
                "NETCASH_OPERATE": 209219260800,
                "DEBT_ASSET_RATIO": 93.64,
                "DPS_HKD": 5.8734,
                "DIVIDEND_RATE": 4.8,
            },
            {
                "SECURITY_CODE": "09988",
                "REPORT_DATE": "2026-03-31 00:00:00",
                "ORG_TYPE": "一般企业",
                "OPERATE_INCOME": 1023670000000,
                "OPERATE_INCOME_SQ": 996347000000,
                "HOLDER_PROFIT": 103592000000,
                "GROSS_PROFIT_RATIO": 39.81,
                "NET_PROFIT_RATIO": 9.98,
                "NETCASH_OPERATE": 76213000000,
            },
        ]
        capex_rows = [
            {"SECURITY_CODE": "00700", "REPORT_DATE": "2025-12-31 00:00:00", "STD_ITEM_NAME": "购建无形资产及其他资产", "AMOUNT": -25393000000},
            {"SECURITY_CODE": "09988", "REPORT_DATE": "2026-03-31 00:00:00", "STD_ITEM_NAME": "购建固定资产", "AMOUNT": -126063000000},
            {"SECURITY_CODE": "09988", "REPORT_DATE": "2026-03-31 00:00:00", "STD_ITEM_NAME": "购建无形资产及其他资产", "AMOUNT": -874000000},
        ]
        org_rows = [
            {"SECURITY_CODE": "00700", "BELONG_INDUSTRY": "软件服务"},
            {"SECURITY_CODE": "00005", "BELONG_INDUSTRY": "银行"},
            {"SECURITY_CODE": "09988", "BELONG_INDUSTRY": "专业零售"},
        ]

        res = uhk.build_hk_rows(hk_items, main_rows, capex_rows, org_rows)
        by_sym = {r[0]: dict(zip(uhk.FIELDS, r)) for r in res["rows"]}

        self.assertEqual(len(res["rows"]), 3)
        self.assertEqual(res["ocf_pos"], 3)
        self.assertEqual(res["fcf_pos"], 0)
        self.assertEqual(res["fcf_neg"], 1)
        self.assertEqual(res["capex_partial"], 1)
        self.assertEqual(res["periods"], ["FY2026", "FY2025"])

        # 腾讯仅披露无形资产及其他资产、未单列购建固定资产：不计算 FCF 并打标 capexPartial=1
        t = by_sym["0700.HK"]
        self.assertEqual(t["end"], "2025-12-31")
        self.assertEqual(t["capex"], 25393000000)
        self.assertIsNone(t["fcf"])
        self.assertEqual(t["capexPartial"], 1)
        self.assertAlmostEqual(t["revYoY"], 13.9, places=1)
        self.assertEqual(t["gm"], 56.2)
        self.assertEqual(t["ind"], "软件服务")

        # 汇丰银行毛利率强制置 None，无资本开支披露时 capexPartial=0
        h = by_sym["0005.HK"]
        self.assertIsNone(h["gm"])
        self.assertIsNone(h["fcf"])
        self.assertEqual(h["capexPartial"], 0)
        self.assertEqual(h["ind"], "银行")

        # 阿里单列购建固定资产，两项 CapEx 累加且 FCF 为负
        a = by_sym["9988.HK"]
        self.assertEqual(a["period"], "FY2026")
        self.assertEqual(a["capex"], 126937000000)
        self.assertEqual(a["fcf"], 76213000000 - 126937000000)
        self.assertEqual(a["capexPartial"], 0)

    def test_should_keep_existing_partial_data_guard(self):
        prev = {"coveredCount": 2000, "fcfPositiveCount": 600, "fcfNegativeCount": 400}
        # 覆盖数低于 500：无论有无错误均拒绝覆写
        keep, _ = uhk.should_keep_existing(prev, {"rows": [0] * 499, "fcf_pos": 300, "fcf_neg": 200}, 0)
        self.assertTrue(keep)
        # 存在抓取错误且覆盖数骤降 > 20%：拒绝覆写
        keep, reason = uhk.should_keep_existing(prev, {"rows": [0] * 1500, "fcf_pos": 500, "fcf_neg": 300}, 2)
        self.assertTrue(keep)
        self.assertIn("80%", reason)
        # 存在抓取错误且 FCF 覆盖骤降 > 50%：拒绝覆写（防止 CapEx 分页失败导致 FCF 归零）
        keep, reason = uhk.should_keep_existing(prev, {"rows": [0] * 1900, "fcf_pos": 200, "fcf_neg": 100}, 1)
        self.assertTrue(keep)
        self.assertIn("FCF", reason)
        # 正常全量抓取：允许写盘
        keep, _ = uhk.should_keep_existing(prev, {"rows": [0] * 1950, "fcf_pos": 580, "fcf_neg": 390}, 0)
        self.assertFalse(keep)


if __name__ == "__main__":
    unittest.main()
