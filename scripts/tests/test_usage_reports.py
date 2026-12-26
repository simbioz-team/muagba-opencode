import csv
import io
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from src.usage.reports import report


def call(identifier, **fields):
    row = dict(id=identifier, at=0, task="T", assignment="A", run="R", step="S",
               attempt=2, role="worker", agent="agent", sessionID="ses", source="assistant",
               requested="p/m#low", model="p/m#high", provider="p", variant="high",
               nartaTask="T-1", peak="yes", subscription="pro", monthlyUSD=20,
               input=1, output=2, reasoning=3, read=4, write=5, contextWindow=100,
               durationMs=50, cost=2, estimatedUSD=3, priceStatus="priced")
    return {**row, **fields}


class ReportsTest(unittest.TestCase):
    def test_priority_coverage_and_resources(self):
        rows = [call("a"), call("a"), call("b", cost=0, source="compaction"),
                call("c", cost=None, estimatedUSD=None, priceStatus="missing", failed=True,
                     missingTokens=True, durationMs=None, contextWindow=200, model=None,
                     input=None, output=None, reasoning=None, read=None, write=None)]
        result = report(rows, {}, {}, "summary")
        self.assertNotIn("calls", result)
        self.assertEqual(result["subscriptions"], [
            {"provider": "p", "subscription": "pro", "monthlyUSD": 20}])
        expected = dict(calls=3, tokens=30, read=8, write=10, recordedUSD=2,
                        estimatedUSD=6, totalUSD=5, unpriced=2, withoutEstimate=1,
                        withoutPrice=1, durationMs=100, contextWindow=200, mismatches=1,
                        compactions=1, failed=1, missingTokens=1, retries=3)
        for field, value in expected.items():
            self.assertEqual(result["total"][field], value, field)

    def test_filters_and_utc(self):
        row = call("a", at=86400000)
        filters = {"from": 86400000, "until": 86400001, "groupBy": "day"}
        rows = [call("before", at=86399999), row, call("after", at=86400001)]
        result = report(rows, filters, {}, "detail")
        self.assertEqual(result["calls"], [row])
        self.assertEqual([g["key"] for g in result["groups"]], [["1970-01-02"]])
        for key in ("task", "assignment", "run", "role", "agent", "provider", "variant",
                    "model", "sessionID", "peak", "subscription", "nartaTask"):
            self.assertEqual(report(rows, {key: "absent"}, {}, "summary")["total"]["calls"], 0)
            self.assertEqual(report(rows, {key: row[key]}, {}, "summary")["total"]["calls"], 3)
        self.assertEqual(report(rows, {"model": "p/m"}, {}, "summary")["total"]["calls"], 3)

    def test_hierarchy_and_unbound(self):
        parents = {json.dumps(["T", "A", "R", "S"]): "parent"}
        rows = [call("a"), call("b", task=None, assignment=None, run=None, step=None,
                                attempt=None, role=None, model=None, cost=6)]
        result = report(rows, {}, parents, "detail")
        groups = {(g["dimension"], tuple(g["key"])): g for g in result["groups"]}
        self.assertEqual(groups["step", ("T", "A", "R", "parent")]["shareOfRecordedUSD"], .25)
        self.assertEqual(groups["attempt", ("T", "A", "R", "S", 2)]["calls"], 1)
        self.assertEqual(groups["model", (None,)]["recordedUSD"], 6)
        for dimension in ("provider", "peak", "agent", "nartaTask", "assignment", "retry"):
            self.assertEqual(sum(g["calls"] for g in result["groups"]
                                 if g["dimension"] == dimension), 2)
        parents['["T","A","R","parent"]'] = "S"
        with self.assertRaisesRegex(ValueError, "Cyclic"):
            report(rows, {}, parents, "summary")

    def test_csv(self):
        row = call("a", task='=x,"\n', role=None, agent="+cmd", peakMultiplier=1.5)
        data = report([row, row], {}, {}, "csv")
        self.assertTrue(data.startswith("task,assignment,run,step,attempt,role,requested,sessionID,"))
        record, = csv.DictReader(io.StringIO(data))
        self.assertEqual(record["task"], "'=x,\"\n")
        self.assertEqual(record["agent"], "'+cmd")
        self.assertEqual(record["role"], "")
        self.assertEqual(record["estimatedUSD"], "3")
        self.assertEqual(record["peakMultiplier"], "1.5")

    def test_csv_api_model_alias(self):
        rows = [call("a", apiModel="billing/model"), call("b", apiModel=None),
                call("c", apiModel={"name": "invalid"})]
        reader = csv.DictReader(io.StringIO(report(rows, {}, {}, "csv")))
        self.assertEqual(reader.fieldnames[-1], "apiModel")
        self.assertEqual([(r["model"], r["apiModel"]) for r in reader],
                         [("p/m#high", "billing/model"), ("p/m#high", "")])
        self.assertEqual(report(rows, {}, {}, "summary")["skipped"], 1)

    def test_api_equivalent(self):
        rows = [call("a", attempt=1, estimatedUSD=6),
                call("b", source="compaction", estimatedUSD=2),
                call("c", estimatedUSD=None)]
        result = report(rows, {"groupBy": "source"}, {}, "summary")
        total = result["total"]
        self.assertEqual(total["tokensWithoutCache"], 18)
        self.assertEqual(total["retryEstimatedUSD"], 2)
        self.assertEqual(total["compactionEstimatedUSD"], 2)
        self.assertEqual(total["coverage"], 2 / 3)
        assistant, compaction = result["groups"]
        self.assertEqual(assistant["shareOfEstimatedUSD"], .75)
        self.assertEqual(assistant["coverage"], .5)
        self.assertEqual(compaction["shareOfEstimatedUSD"], .25)
        self.assertIsNone(report([], {}, {}, "summary")["total"]["coverage"])
        zero = report([call("a", estimatedUSD=0)], {}, {}, "summary")
        self.assertIsNone(zero["groups"][0]["shareOfEstimatedUSD"])
        self.assertEqual(zero["total"]["coverage"], 1)
        missing = report([call("a"), call("b", source="other", estimatedUSD=None, cost=0)],
                         {"groupBy": "source"}, {}, "summary")["groups"][1]
        self.assertIsNone(missing["shareOfEstimatedUSD"])
        self.assertIsNone(missing["shareOfRecordedUSD"])
        self.assertEqual(missing["coverage"], 0)

    def test_legacy_fields_before_filters(self):
        old = call("a", provider=None, variant=None, task="T-123", nartaTask=None)
        filters = dict(provider="p", variant="high", nartaTask="T-123")
        row, = report([old], filters, {}, "detail")["calls"]
        self.assertEqual({k: row[k] for k in filters}, filters)
        self.assertIsNone(old["provider"])
        self.assertFalse(report([call("b", task="T-123")], filters, {}, "detail")["calls"])

    def test_invalid_legacy_rows_are_counted(self):
        bad = [None, {}, call("a", input=-1), call("b", model=[]), call("c", at=2**62),
               call("d", cost="2"), call("e", estimatedUSD=float("nan")), call("f", step={}),
               call("g", attempt=True), call("h", output=1.5), call("i", priceVersion=[])]
        rows = [*bad, call("a", priceVersion=1)]
        result = report(rows, {}, {}, "detail")
        self.assertEqual(result["skipped"], len(bad))
        self.assertEqual(result["calls"], rows[-1:])
        self.assertEqual(len(list(csv.DictReader(io.StringIO(report(rows, {}, {}, "csv"))))), 1)

    def test_one_dimension_zero_estimate_and_empty_input(self):
        row = call("a", cost=0, estimatedUSD=0, attempt=1)
        result = report([row], {"groupBy": "retry"}, {}, "summary")
        group, = result["groups"]
        self.assertEqual(group["key"], [False])
        self.assertIsNone(group["shareOfRecordedUSD"])
        self.assertEqual(group["withoutPrice"], 0)
        self.assertEqual(report([], {}, {}, "summary")["groups"], [])
        with self.assertRaises(ValueError):
            report([], {"groupBy": "invalid"}, {}, "summary")
