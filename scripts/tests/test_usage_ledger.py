"""Exercise the isolated Python CLI with deterministic pricing/report adapters."""

import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

LEDGER = Path(__file__).resolve().parents[2] / "src/usage/ledger.py"
ROW = dict(
    id="a",
    at=10,
    task=None,
    sessionID="s",
    model="p/m#v",
    cost=0,
    input=2,
    output=3,
    read=0,
    write=0,
    reasoning=0,
    source="assistant",
    failed=True,
)


class LedgerTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        self.cli = root / "ledger.py"
        shutil.copyfile(LEDGER, self.cli)
        self.db = root / "private" / "usage.sqlite3"
        (root / "pricing.py").write_text("""
import sqlite3
def prepare(db, model, catalog, config):
    other = sqlite3.connect(db.execute("pragma database_list").fetchone()[2], timeout=0)
    other.execute("begin immediate")
    other.close()
    return {"model": model, "catalog": catalog, "config": config}
def price(db, row, config):
    if row["id"] == "bad":
        raise ValueError("invalid")
    return {"estimatedUSD": config.get("rate"), "snapshot": config}
""")
        shutil.copyfile(LEDGER.with_name("reports.py"), root / "reports.py")

    def stub_report(self):
        with (self.cli.parent / "reports.py").open("a") as f:
            f.write("""
def report(rows, filters, parents, format):
    if format == "csv":
        return "a,b\\r\\n"
    return dict(rows=list(rows), filters=filters, parents=parents, format=format)
""")

    def call(self, action, **kwargs):
        p = subprocess.run(
            [sys.executable, "-I", self.cli, self.db],
            input=json.dumps(dict(action=action, **kwargs)).encode(),
            capture_output=True,
            check=True,
            timeout=20,
        )
        return p.stdout if kwargs.get("format") == "csv" else json.loads(p.stdout)

    def test_monitor_scopes_live_and_legacy_rows(self):
        self.call("append", rows=[ROW, dict(ROW, id="foreign", sessionID="other")], config={"rate": 2})
        args = {"from": 10, "sessions": ["s"], "rows": [ROW, dict(ROW, id="older", at=9)]}
        calls = self.call("monitor", **args)["calls"]
        self.assertEqual([row["id"] for row in calls], ["a"])
        self.assertEqual(calls[0]["estimatedUSD"], 2)

    def test_snapshot_and_legacy(self):
        self.stub_report()
        self.call("append", rows=[ROW], config={"rate": 2})
        self.call("append", rows=[dict(ROW, at=11)], config={"rate": 9})
        legacy = dict(ROW, id="b", at=12)
        args = {
            "filter": {"from": 10, "until": 13},
            "parents": {'["t","a","r","s"]': "p"},
        }
        result = self.call(
            "report", format="detail", rows=[legacy, legacy, ROW], **args
        )
        self.assertEqual(result["parents"], args["parents"])
        self.assertEqual(result["filters"], args["filter"])
        self.assertEqual(result["format"], "detail")
        a, b = result["rows"]
        self.assertEqual(a, dict(ROW, estimatedUSD=2, snapshot={"rate": 2}))
        self.assertEqual(b["id"], "b")
        self.assertIsNone(b["estimatedUSD"])
        self.assertEqual(self.call("report")["rows"], [a])
        self.assertEqual(self.call("report", format="csv"), b"a,b\r\n")

    def test_interval_live_wins_even_outside_window(self):
        self.stub_report()
        self.call(
            "append", rows=[ROW, dict(ROW, id="b", at=20), dict(ROW, id="c", at=30)]
        )
        rows = self.call(
            "report",
            filter={"from": 20, "until": 30},
            rows=[dict(ROW, at=21), dict(ROW, id="d", at=30)],
        )["rows"]
        self.assertEqual([r["id"] for r in rows], ["b"])
        with sqlite3.connect(self.db) as db:
            plan = db.execute(
                "EXPLAIN QUERY PLAN SELECT payload FROM calls WHERE at>=20 AND at<30"
            )
            self.assertIn("USING INDEX", str(plan.fetchall()))

    def test_invalid_does_not_claim_id(self):
        bad = dict(ROW, durationMs=-1)
        result = self.call("append", rows=[bad, ROW, None, dict(ROW, id="b")])
        self.assertEqual((result["inserted"], result["skipped"]), (2, 2))
        invalid = dict(ROW, id="c", durationMs=-1)
        result = self.call("report", format="detail", rows=[invalid, dict(ROW, id="c")])
        self.assertEqual(result["skipped"], 1)
        self.assertCountEqual([row["id"] for row in result["calls"]], ["a", "b", "c"])

    def test_invalid_snapshot(self):
        result = self.call("append", rows=[ROW], config={"rate": -1})
        self.assertEqual(result["skipped"], 1)
        self.assertEqual(self.call("append", rows=[ROW])["inserted"], 1)

    def test_recover_old_invalid_live(self):
        self.call("append", rows=[])
        with sqlite3.connect(self.db) as db:
            db.execute(
                "INSERT INTO calls VALUES(?,?,?)",
                ("a", 10, json.dumps(dict(ROW, durationMs=-1))),
            )
        result = self.call("report", format="detail", rows=[ROW])
        self.assertEqual(result["skipped"], 1)
        self.assertTrue(result["calls"][0]["legacy"])
        self.call("append", rows=[dict(ROW, at=11)])
        result = self.call("report", format="detail", rows=[ROW])
        self.assertEqual(result["skipped"], 0)
        self.assertEqual([r["at"] for r in result["calls"]], [11])

    def test_missing_tokens_upgrade_only_within_source(self):
        partial = dict(ROW, missingTokens=True, input=0, output=0)
        result = self.call("report", rows=[partial, ROW])
        self.assertEqual(result["total"]["input"], 2)
        self.call("append", rows=[partial])
        result = self.call("report", rows=[ROW])
        self.assertEqual(result["total"]["missingTokens"], 1)
        self.call("append", rows=[ROW, partial])
        result = self.call("report", rows=[partial])
        self.assertEqual(result["total"]["calls"], 1)
        self.assertEqual(result["total"]["input"], 2)

    def test_prepare_unlocked(self):
        args = dict(model="p/m", catalog={"p": {}}, config={"rate": 2})
        self.assertEqual(self.call("prepare", **args), args)

    def test_rollback(self):
        with self.assertRaises(subprocess.CalledProcessError):
            self.call("append", rows=[ROW, dict(ROW, id="bad")])
        self.assertEqual(self.call("report")["total"]["calls"], 0)

    def test_concurrent_first_open(self):
        def append(i):
            self.call("append", rows=[ROW, dict(ROW, id=str(i))])

        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(append, range(16)))
        ids = [r["id"] for r in self.call("report", format="detail")["calls"]]
        self.assertCountEqual(ids, ["a", *map(str, range(16))])
        self.assertEqual(self.db.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.db.parent.stat().st_mode & 0o777, 0o700)

    def test_unprotected_files_and_directory(self):
        self.db.parent.mkdir()
        self.db.parent.chmod(0o777)
        with self.assertRaises(subprocess.CalledProcessError):
            self.call("append", rows=[ROW])
        self.assertFalse(self.db.exists())
        self.db.parent.chmod(0o700)
        self.db.touch()
        self.db.chmod(0o644)
        with self.assertRaises(subprocess.CalledProcessError):
            self.call("append", rows=[ROW])
        self.assertEqual(self.db.stat().st_size, 0)

    def test_links(self):
        target = self.cli.parent / "target"
        target.mkdir()
        self.db.parent.symlink_to(target)
        with self.assertRaises(subprocess.CalledProcessError):
            self.call("append", rows=[ROW])
        self.assertFalse(list(target.iterdir()))
        self.db.parent.unlink()
        self.db.parent.mkdir()
        victim = target / "victim"
        victim.write_bytes(b"untouched")
        for suffix in ("", "-journal", "-wal", "-shm"):
            with self.subTest(suffix=suffix):
                link = Path(str(self.db) + suffix)
                link.symlink_to(victim)
                with self.assertRaises(subprocess.CalledProcessError):
                    self.call("append", rows=[ROW])
                link.unlink()
        os.link(victim, self.db)
        with self.assertRaises(subprocess.CalledProcessError):
            self.call("append", rows=[ROW])
        self.assertEqual(victim.read_bytes(), b"untouched")


if __name__ == "__main__":
    unittest.main()
