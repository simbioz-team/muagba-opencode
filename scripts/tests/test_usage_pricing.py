import json
import os
import sqlite3
import sys
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src" / "usage"))
import pricing


RATE = {"input": 1, "output": 2, "cache": {"read": 0.1, "write": 3}}
MODEL = "opencode-go/glm-5.4"
ROW = dict(model=MODEL + "#high", input=100, output=5, reasoning=2, read=10, write=3,
           cost=0, failed=False, missingTokens=False, contextWindow=200000)


class PricingTest(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, OPENCODE_DISABLE_MODELS_DEV="0")
        self.addCleanup(env.stop)
        env.start()
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        network = patch.object(pricing, "HTTPSConnection")
        self.addCleanup(network.stop)
        self.network = network.start()
        self.conn = self.network.return_value
        self.response = self.conn.getresponse.return_value
        self.response.status = 200
        self.response.getheader.return_value = None

    def feed(self, cost, provider="opencode-go", name="glm-5.4"):
        data = {provider: {"models": {name: {"id": name, "cost": cost}}}}
        self.response.read1.side_effect = [json.dumps(data).encode(), b""]

    def quote(self, plan=None, **changes):
        config = {"plans": {MODEL: plan}} if plan is not None else {}
        return pricing.price(self.db, {**ROW, **changes}, config)

    def test_catalog_versions_and_context(self):
        tier = {**RATE, "input": 4, "tier": {"size": 113}}
        catalog = {"cost": [tier, RATE], "contextWindow": 200000}
        first = pricing.prepare(self.db, MODEL, catalog, {})
        self.assertEqual(self.quote()["estimatedUSD"], 124e-6)
        self.assertEqual(self.quote(input=101)["estimatedUSD"], 428e-6)
        self.assertEqual(first["priceVersion"], self.quote()["priceVersion"])
        second = pricing.prepare(self.db, MODEL, {"cost": [RATE]}, {})
        self.assertNotEqual(first["priceVersion"], second["priceVersion"])
        self.assertEqual(self.db.execute("SELECT count(*) FROM usage_prices").fetchone()[0], 2)
        self.network.assert_not_called()

    def test_explicit_alias_pins_api_price_but_not_api_subscription(self):
        api = "provider/family/model"
        plan = dict(apiModel=api, subscription="local", monthlyUSD=19,
                    peak=dict(timezone="UTC", days=[4], start="00:00", end="01:00", multiplier=2))
        config = {"plans": {MODEL: plan, api: {"free": True, "subscription": "foreign"}}}
        self.feed({"input": 2, "output": 2, "cache_read": 0.1, "cache_write": 3},
                  provider="provider", name="family/model")
        with self.db:
            a = pricing.prepare(self.db, ROW["model"], {"cost": [RATE], "apiModel": "other/y"}, config)
        self.assertEqual((a["model"], a["apiModel"]), (MODEL, api))
        self.assertEqual(self.quote(plan, started=3600000)["estimatedUSD"], 224e-6)
        self.assertEqual(pricing.prepare(self.db, api, {}, {})["priceVersion"], a["priceVersion"])
        plan["apiModel"] = "changed/x"
        row = self.quote(plan, prepared=a, started=0)
        self.assertEqual((row["apiModel"], row["estimatedUSD"]), (api, 448e-6))
        self.assertEqual((row["subscription"], row["monthlyUSD"]), ("local", 19))
        self.assertIsNone(self.quote(plan, prepared=dict(a, apiModel="wrong/id"))["estimatedUSD"])
        self.assertIsNone(self.quote(plan, prepared=None)["estimatedUSD"])
        self.assertEqual(self.network.call_count, 1)

    def test_catalog_alias_fallback_and_manual_priority(self):
        alias = "other/x"
        catalog = {"apiModel": alias, "cost": [RATE]}
        for plan, expected in (({"free": True, "apiModel": alias}, 0),
                               ({"cost": [{**RATE, "input": 3}], "apiModel": alias}, 324e-6),
                               ({}, 124e-6)):
            with self.db:
                prepared = pricing.prepare(self.db, MODEL, catalog, {"plans": {MODEL: plan}})
            self.assertIsNone(prepared.get("apiModel"))
            self.assertEqual(self.quote(prepared=prepared)["estimatedUSD"], expected)
        self.network.assert_not_called()
        self.feed({"input": 2, "output": 2, "cache_read": 0.1, "cache_write": 3}, provider="other", name="x")
        prepared = pricing.prepare(self.db, MODEL, {"cost": [], "apiModel": alias}, {})
        self.assertEqual(prepared["apiModel"], alias)
        self.assertEqual(self.quote(prepared=prepared)["estimatedUSD"], 224e-6)
        self.assertEqual(self.network.call_count, 1)

    def test_bad_explicit_alias_never_guesses(self):
        for alias in ("model", "/x", "provider/", "p/x#variant", "a b/x", True):
            prepared = pricing.prepare(self.db, MODEL, {"cost": [RATE]}, {"plans": {MODEL: {"apiModel": alias}}})
            self.assertEqual(prepared["priceStatus"], "invalid")
            self.assertIsNone(self.quote(prepared=prepared)["estimatedUSD"])
        self.network.assert_not_called()

    def test_prepared_pins_model_version_peak_and_subscription(self):
        plan = dict(subscription="old", monthlyUSD=10,
                    peak=dict(timezone="UTC", days=[4], start="00:00", end="01:00", multiplier=2))
        config = {"plans": {MODEL: plan}}
        a = pricing.prepare(self.db, MODEL, {"cost": [RATE]}, config)
        plan["peak"]["multiplier"] = 3
        plan.update(subscription="new", monthlyUSD=20)
        b = pricing.prepare(self.db, MODEL, {"cost": [{**RATE, "input": 4}]}, config)
        row = dict(ROW, started=0, input=1000000, read=0, write=0, output=0, reasoning=0)
        result = pricing.price(self.db, dict(row, prepared=json.loads(json.dumps(a))), config)
        self.assertEqual(result["estimatedUSD"], 2)
        self.assertEqual(result["priceVersion"], a["priceVersion"])
        self.assertEqual((result["subscription"], result["monthlyUSD"]), ("old", 10))
        self.assertEqual(pricing.price(self.db, dict(row, prepared=b), {})["estimatedUSD"], 12)
        foreign = pricing.prepare(self.db, "other/x", {"cost": [RATE]}, {})
        for bad in (None, {}, foreign, dict(a, priceVersion=foreign["priceVersion"]),
                    dict(a, priceVersion=999), dict(a, priceVersion=True)):
            result = pricing.price(self.db, dict(row, prepared=bad), config)
            self.assertIsNone(result["estimatedUSD"])
            self.assertIsNone(result["priceVersion"])
            self.assertIsNone(result["monthlyUSD"])
        self.network.assert_not_called()

    def test_unchanged_catalog_requires_real_revalidation(self):
        catalog = {"cost": [RATE]}
        with patch.object(pricing, "time", return_value=0):
            a = pricing.prepare(self.db, MODEL, catalog, {})
        with patch.object(pricing, "time", return_value=6 * 86400):
            pricing.prepare(self.db, MODEL, catalog, {})
        self.db.commit()
        self.network.assert_not_called()
        with patch.object(pricing, "time", return_value=7 * 86400):
            self.response.status = 503
            stale = pricing.prepare(self.db, MODEL, catalog, {})
            self.assertEqual(stale["priceStatus"], "stale")
            self.assertIsNone(self.quote(prepared=stale)["estimatedUSD"])
            self.assertEqual(self.quote(prepared=a)["estimatedUSD"], 124e-6)
            self.db.commit()
            self.assertEqual(pricing.prepare(self.db, MODEL, catalog, {})["priceStatus"], "stale")
            self.assertEqual(self.network.call_count, 1)
        with patch.object(pricing, "time", return_value=7 * 86400 + 300):
            self.response.status = 200
            self.feed({"input": 2, "output": 2, "cache_read": 0.1, "cache_write": 3})
            pricing.prepare(self.db, MODEL, catalog, {})
            current = pricing.prepare(self.db, MODEL, catalog, {})
            self.assertEqual(current["priceSource"], "models.dev")
            self.assertEqual(self.quote(prepared=current)["estimatedUSD"], 224e-6)
            self.assertEqual(self.network.call_count, 2)

    def test_zero_base_not_made_free_by_paid_tier(self):
        plan = {"cost": [{"input": 0, "output": 0, "cache": {"read": 0, "write": 0}},
                         {**RATE, "tier": {"size": 200000}}]}
        self.assertIsNone(self.quote(plan)["estimatedUSD"])
        self.assertEqual(self.quote(plan, input=200001)["estimatedUSD"], 200025e-6)
        self.assertEqual(self.quote({"free": True})["estimatedUSD"], 0)

    def test_remote_exact_id_cache_and_expiry(self):
        self.feed({"input": 1, "output": 2, "cache_read": 0.1, "cache_write": 3,
                   "context_over_200k": {"input": 9, "output": 9},
                   "tiers": [{"tier": {"type": "context", "size": 272000},
                              "input": 2, "output": 4, "reasoning": 5}]})
        with patch.object(pricing, "time", return_value=100):
            pricing.prepare(self.db, ROW["model"], {}, {})
            pricing.prepare(self.db, MODEL, {}, {})
            self.assertEqual(self.quote(input=210000)["estimatedUSD"], 210024e-6)
            self.assertEqual(self.quote(input=272001, read=0, write=0)["estimatedUSD"], 544032e-6)
            self.assertIsNone(self.quote(input=272001)["estimatedUSD"])
        self.network.assert_called_once_with("models.dev", timeout=5)
        self.conn.request.assert_called_once_with("GET", "/api.json")
        self.db.commit()
        self.conn.request.side_effect = TimeoutError()
        with patch.object(pricing, "time", return_value=100 + 7 * 86400):
            result = pricing.prepare(self.db, MODEL, {}, {})
            self.assertEqual(result["priceStatus"], "stale")
            self.assertIsNone(self.quote()["estimatedUSD"])
        self.assertEqual(self.network.call_count, 2)

    def test_no_aliases_or_implicit_free(self):
        self.feed(RATE, provider="other")
        pricing.prepare(self.db, MODEL, {"cost": [{"input": 0, "output": 0}]}, {})
        self.assertIsNone(self.quote()["estimatedUSD"])
        self.assertEqual(self.quote({"free": True})["estimatedUSD"], 0)
        self.assertIsNone(self.quote({"free": True, "cost": [RATE]})["estimatedUSD"])
        self.assertIsNone(self.quote({"cost": [{**RATE, "output": -1}]})["estimatedUSD"])

    def test_expired_catalog_replaced_and_manual_removal(self):
        config = {"maxAgeDays": 1}
        with patch.object(pricing, "time", return_value=100):
            pricing.prepare(self.db, MODEL, {"cost": [RATE]}, config)
            self.assertEqual(self.quote({"free": True})["estimatedUSD"], 0)
            self.assertEqual(self.quote()["estimatedUSD"], 124e-6)
        self.db.commit()
        with patch.object(pricing, "time", return_value=86500):
            self.feed({"input": 2, "output": 2, "cache_read": 0.1, "cache_write": 3})
            pricing.prepare(self.db, MODEL, {}, config)
            self.assertEqual(self.quote()["estimatedUSD"], 224e-6)
            self.assertEqual(self.quote()["priceSource"], "models.dev")

    def test_negative_cache_per_model_ttl_and_overrides(self):
        def miss(key):
            self.assertFalse(self.db.in_transaction)

        with patch.object(pricing, "_lookup", side_effect=miss) as lookup, \
                patch.object(pricing, "time", return_value=0) as clock:
            for model in (MODEL, ROW["model"], "other/glm-5.4", "opencode-go/other"):
                with self.db:
                    self.assertEqual(pricing.prepare(self.db, model, {}, {})["priceStatus"], "missing")
            self.assertEqual(lookup.call_count, 3)
            clock.return_value = 86
            with self.db:
                pricing.prepare(self.db, MODEL, {}, {"maxAgeDays": 0.001})
            self.assertEqual(lookup.call_count, 3)
            clock.return_value = 87
            with self.db:
                pricing.prepare(self.db, MODEL, {}, {"maxAgeDays": 0.001})
            self.assertEqual(lookup.call_count, 4)
            self.assertEqual(self.quote({"cost": [RATE]})["estimatedUSD"], 124e-6)
            self.assertEqual(pricing.prepare(self.db, MODEL, {"cost": [RATE]}, {})["priceStatus"], "ok")
            self.assertEqual(self.quote()["estimatedUSD"], 124e-6)
            self.assertEqual(lookup.call_count, 4)

    def test_offline_and_open_transaction_do_not_seed_misses(self):
        self.response.status = 503
        with patch.dict(os.environ, OPENCODE_DISABLE_MODELS_DEV="1"), self.db:
            pricing.prepare(self.db, MODEL, {}, {})
        self.db.execute("BEGIN")
        pricing.prepare(self.db, MODEL, {}, {})
        self.assertTrue(self.db.in_transaction)
        self.db.commit()
        self.network.assert_not_called()
        self.response.status = 200
        self.feed({"input": 1, "output": 1})
        self.assertEqual(pricing.prepare(self.db, MODEL, {}, {})["priceStatus"], "ok")
        self.assertEqual(self.network.call_count, 1)

    def test_network_fails_closed(self):
        for status, length in [(302, None), (200, str(100 << 20))]:
            self.response.status = status
            self.response.getheader.return_value = length
            with self.db:
                self.assertEqual(pricing.prepare(self.db, MODEL + str(status), {}, {})["priceStatus"], "missing")
        self.response.read1.assert_not_called()
        self.response.getheader.return_value = None
        self.response.read1.side_effect = [b"x" * (17 << 20), b""]
        self.assertEqual(pricing.prepare(self.db, MODEL, {}, {})["priceStatus"], "missing")
        self.assertEqual(self.conn.close.call_count, 3)

    @patch.dict(os.environ, OPENCODE_DISABLE_MODELS_DEV="1")
    def test_disabled_no_network_even_on_miss_or_expiry(self):
        self.response.status = 503
        with patch.object(pricing, "time", return_value=100):
            self.assertEqual(pricing.prepare(self.db, MODEL, {}, {})["priceStatus"], "missing")
            pricing.prepare(self.db, MODEL, {"cost": [RATE]}, {})
            self.assertEqual(pricing.prepare(self.db, MODEL, {}, {})["priceStatus"], "ok")
        with patch.object(pricing, "time", return_value=100 + 7 * 86400):
            self.assertEqual(pricing.prepare(self.db, MODEL, {}, {})["priceStatus"], "stale")
        self.network.assert_not_called()

    def test_applied_multiplier_and_unknown_peak(self):
        peak = dict(timezone="UTC", days=[4], start="00:00", end="01:00", multiplier=1.5)
        plan = dict(peak=peak, cost=[RATE], monthlyUSD=10)
        for started, expected, amount in [(0, 1.5, 186e-6), (3600000, 1, 124e-6), (None, None, None)]:
            row = self.quote(plan, started=started)
            self.assertEqual(row["peakMultiplier"], expected)
            self.assertEqual(row["estimatedUSD"], amount)
            self.assertEqual(row["monthlyUSD"], 10)
        self.assertEqual(self.quote(plan)["priceStatus"], "incomplete")
        peak["multiplier"] = -2
        self.assertEqual(self.quote(plan, started=0)["priceStatus"], "invalid")
        del peak["multiplier"]
        self.assertEqual(self.quote(plan)["peakMultiplier"], 1)
        self.assertEqual(self.quote(plan)["estimatedUSD"], 124e-6)

    def test_historical_current_estimate_requires_explicit_opt_in(self):
        plan = {"cost": [RATE]}
        with patch.object(pricing, "_snapshot", side_effect=AssertionError("unexpected tariff lookup")):
            for flags in ({}, {"estimateCurrent": False}, {"estimateCurrent": 1}):
                result = self.quote(plan, historical=True, **flags)
                self.assertEqual(result["priceStatus"], "historicalUnknown")
                self.assertIsNone(result["estimatedUSD"])
                self.assertIsNone(result["priceVersion"])
        flags = {"historical": True, "estimateCurrent": True}
        result = self.quote(plan, **flags)
        self.assertEqual(result["priceStatus"], "currentEstimate")
        self.assertEqual(result["estimatedUSD"], 124e-6)
        self.assertEqual(self.quote(plan, missingTokens=True, **flags)["priceStatus"], "missingTokens")
        self.assertEqual(self.quote(estimateCurrent=True, historical=False, plan=plan)["priceStatus"], "ok")
        self.network.assert_not_called()

    def test_manual_subscription_not_a_charge(self):
        plan = {"subscription": "Go", "monthlyUSD": 10, "cost": [RATE]}
        result = self.quote(plan, failed=True)
        self.assertEqual(result["estimatedUSD"], 124e-6)
        self.assertEqual((result["monthlyUSD"], result["subscription"]), (10, "Go"))
        for changes in ({"missingTokens": True}, {"write": -1}, {"output": None}):
            self.assertIsNone(self.quote(plan, **changes)["estimatedUSD"])
        self.assertIsNone(self.quote({"subscription": "Go", "monthlyUSD": 10})["estimatedUSD"])
        self.network.assert_not_called()

    def test_peak_local_start_day_dst_and_end_exclusive(self):
        peak = {"timezone": "America/New_York", "days": [6], "start": "23:00", "end": "03:30"}
        plan = {"peak": peak}
        for instant, expected in [("2026-03-08T04:00Z", "yes"), ("2026-03-08T07:29Z", "yes"),
                                  ("2026-03-08T07:30Z", "no"), ("2026-03-09T04:00Z", "no")]:
            started = datetime.fromisoformat(instant).timestamp() * 1000
            self.assertEqual(self.quote(plan, started=started)["peak"], expected)
        self.assertEqual(self.quote(plan)["peak"], "unknown")
        self.assertEqual(self.quote({"peak": {**peak, "timezone": "../bad"}}, started=0)["peak"], "unknown")
        self.assertEqual(self.quote()["peak"], "na")


if __name__ == "__main__":
    unittest.main()
