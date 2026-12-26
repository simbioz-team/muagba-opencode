import json
import shutil
import sqlite3
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


class HistoryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.script = ROOT / "src/usage/history.py"
        self.source = self.root / "source?#.db"
        self.ledger = self.root / ".opencode/logs/usage.sqlite3"
        self.settings = self.root / ".muagba/local/usage.yaml"
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        with sqlite3.connect(self.source) as db:
            db.executescript("""
                CREATE TABLE project(id, worktree, vcs);
                CREATE TABLE session_v2(id, project_id, parent_id, fork_session_id, fork_boundary);
                CREATE TABLE session_message(id, session_id, type, time_updated, data);
                INSERT INTO session_v2 VALUES ('s',1,'parent',NULL,NULL),
                    ('fork',1,NULL,'s',1), ('foreign',2,NULL,NULL,NULL);
            """)
            db.executemany(
                "INSERT INTO project VALUES (?,?,'git')",
                [(1, str(self.root)), (2, str(self.root) + "-other")],
            )
            for sid, mid, kind, end in [
                ("s", "a", "assistant", 11),
                ("s", "b", "compaction", 12),
                ("s", "c", "assistant", 13),
                ("s", "d", "user", 11),
                ("fork", "copy", "assistant", 11),
                ("foreign", "other", "assistant", 11),
                ("s", "unfinished", "assistant", None),
            ]:
                data = dict(
                    content="SECRET",
                    agent="worker",
                    time={"created": 10},
                    model={"providerID": "p", "id": "m", "variant": mid},
                    tokens=dict(
                        input=1, output=2, reasoning=3, cache=dict(read=4, write=5)
                    ),
                )
                if kind == "compaction":
                    data["status"] = "completed"
                else:
                    data["time"]["completed"] = end
                if mid == "c":
                    data.pop("tokens")
                    data["error"] = {"message": "SECRET"}
                db.execute(
                    "INSERT INTO session_message VALUES (?,?,?,?,?)",
                    (mid, sid, kind, end, json.dumps(data)),
                )

    def invoke(self, *args, fail=False):
        p = subprocess.run(
            ["python3", "-I", str(self.script), "--db", str(self.source), *args],
            cwd=self.root,
            capture_output=True,
            text=True,
        )
        self.assertNotIn("SECRET", p.stdout + p.stderr)
        self.assertEqual(p.returncode != 0, fail, p.stderr)
        return {} if fail else json.loads(p.stdout)

    def test_isolation_and_replay(self):
        before = self.source.read_bytes()
        self.assertEqual(self.invoke("--from", "11", "--until", "13")["candidates"], 2)
        self.assertEqual(self.invoke("--from", "12", "--until", "13")["candidates"], 1)
        self.invoke("--apply", fail=True)
        self.invoke("--estimate-current", fail=True)
        self.assertFalse(self.ledger.exists())
        self.assertEqual(self.invoke("--apply", "--until", "14")["inserted"], 3)
        self.assertEqual(self.invoke("--apply", "--until", "14")["inserted"], 0)
        self.assertEqual(self.source.read_bytes(), before)
        with sqlite3.connect(self.ledger) as db:
            rows = {
                k: json.loads(v) for k, v in db.execute("SELECT id,payload FROM calls")
            }
        self.assertNotIn("SECRET", str(rows))
        a = rows["s:a"]
        self.assertTrue(a["historical"])
        self.assertFalse(a["estimateCurrent"])
        self.assertEqual(a["priceStatus"], "historicalUnknown")
        self.assertIsNone(a["estimatedUSD"])
        self.assertEqual(a["model"], "p/m#a")
        self.assertEqual(a["parentID"], "parent")
        self.assertEqual(a["role"], "worker")
        self.assertEqual(
            [a[k] for k in ("input", "output", "reasoning", "read", "write")],
            [1, 2, 3, 4, 5],
        )
        self.assertEqual(rows["s:b"]["source"], "compaction")
        self.assertTrue(rows["s:c"]["failed"] and rows["s:c"]["missingTokens"])

    def test_live_and_legacy(self):
        self.ledger.parent.mkdir(parents=True)
        old = dict(id="s:a", at=11, task="T", assignment="A", run="R", role="bound")
        self.ledger.with_suffix(".jsonl").write_text(json.dumps(old) + "\n")
        self.assertEqual(self.invoke("--until", "14")["skippedCompactions"], 1)
        self.assertEqual(self.invoke("--apply", "--until", "14")["inserted"], 2)
        with sqlite3.connect(self.ledger) as db:
            row = json.loads(
                db.execute("SELECT payload FROM calls WHERE id='s:a'").fetchone()[0]
            )
            self.assertEqual({k: row[k] for k in old}, old)
            db.execute("INSERT INTO calls VALUES ('live',10,'{}')")
        self.assertEqual(self.invoke("--until", "14")["maxCompactionUntil"], 10)

    def test_existing_live_assistant_wins(self):
        self.ledger.parent.mkdir(parents=True)
        with sqlite3.connect(self.ledger) as db:
            db.execute(
                "CREATE TABLE calls(id TEXT PRIMARY KEY, at INTEGER, payload TEXT)"
            )
            db.execute("INSERT INTO calls VALUES ('s:a',11,'{}')")
        self.ledger.chmod(0o600)
        self.assertEqual(self.invoke("--apply", "--until", "14")["inserted"], 1)
        with sqlite3.connect(self.ledger) as db:
            self.assertEqual(
                db.execute("SELECT payload FROM calls WHERE id='s:a'").fetchone(),
                ("{}",),
            )

    def test_unsafe_local_path(self):
        self.settings.parent.mkdir(parents=True)
        self.settings.symlink_to(self.root / "missing")
        self.invoke("--apply", "--until", "14", fail=True)
        self.assertFalse(self.ledger.exists())
        self.settings.unlink()
        self.settings.parent.rmdir()
        self.settings.parent.symlink_to(self.root)
        self.invoke("--apply", "--until", "14", fail=True)
        self.assertFalse(self.ledger.exists())

    @unittest.skipUnless((ROOT / "node_modules/yaml").is_dir(), "requires npm ci")
    def test_invalid_settings_before_write(self):
        self.settings.parent.mkdir(parents=True)
        self.settings.write_text("plans: {p/m: {free: SECRET}}")
        for options in [[], ["--estimate-current"]]:
            self.invoke("--apply", "--until", "14", *options, fail=True)
            self.assertFalse(self.ledger.exists())

    @unittest.skipUnless((ROOT / "node_modules/yaml").is_dir(), "requires npm ci")
    def test_local_prices_override_cached_catalog(self):
        linked = self.root / "linked"
        subprocess.run(
            [
                "git",
                "-c",
                "user.name=test",
                "-c",
                "user.email=test@example.com",
                "commit",
                "-qm",
                "test",
                "--allow-empty",
            ],
            cwd=self.root,
            check=True,
        )
        subprocess.run(
            ["git", "worktree", "add", "-q", "--detach", str(linked)],
            cwd=self.root,
            check=True,
        )
        rate = {
            "input": 1,
            "output": 1,
            "reasoning": 1,
            "cache": {"read": 1, "write": 1},
        }
        subprocess.run(
            [
                "python3",
                "-I",
                str(self.script.with_name("ledger.py")),
                str(self.ledger),
            ],
            input=json.dumps(
                dict(action="prepare", model="p/m", catalog={"cost": [rate]})
            ),
            text=True,
            capture_output=True,
            check=True,
        )
        self.settings.parent.mkdir(parents=True)
        self.settings.write_text("plans: {p/m: {free: true}}")
        self.invoke(
            "--project", str(linked), "--apply", "--until", "12", "--estimate-current"
        )
        self.settings.write_text(
            "plans:\n  p/m:\n"
            f"    cost: [{json.dumps(rate)}]\n"
            "    peak: {timezone: UTC, start: '00:00', end: '00:01', days: [4], multiplier: 3}\n"
            "bindings: [{sessionID: s, from: 0, nartaTask: T-123}]\n"
        )
        self.invoke("--apply", "--until", "13", "--estimate-current")
        with sqlite3.connect(self.ledger) as db:
            a, b = [
                json.loads(v)
                for (v,) in db.execute("SELECT payload FROM calls ORDER BY id")
            ]
        self.assertEqual(a["estimatedUSD"], 0)
        self.assertEqual(a["priceSource"], "manual")
        self.assertEqual(b["estimatedUSD"], 0.000045)
        self.assertEqual(b["peak"], "yes")
        self.assertEqual(b["priceStatus"], "currentEstimate")
        self.assertEqual(b["prepared"]["priceVersion"], b["priceVersion"])
        self.assertEqual(b["nartaTask"], "T-123")

    def test_prepare_once_before_append(self):
        # No network or real API prices in the test.
        self.script = self.root / "src/usage/history.py"
        self.script.parent.mkdir(parents=True)
        shutil.copy(ROOT / "src/usage/history.py", self.script)
        (self.root / "scripts").mkdir()
        shutil.copy(ROOT / "scripts/runtime_paths.py", self.root / "scripts")
        self.script.with_name("ledger.py").write_text(
            "import sys,json\n"
            "with open('requests','a') as f: print(json.dumps(json.load(sys.stdin)),file=f)\n"
            'print(\'{"inserted":3,"priceVersion":42}\')\n'
        )
        self.invoke("--apply", "--until", "14", "--estimate-current")
        prepare, append = map(
            json.loads, (self.root / "requests").read_text().splitlines()
        )
        self.assertEqual(prepare, {"action": "prepare", "model": "p/m", "config": {}})
        self.assertEqual(append["action"], "append")
        self.assertEqual(len(append["rows"]), 3)
        for row in append["rows"]:
            self.assertTrue(row["historical"] and row["estimateCurrent"])
            self.assertEqual(row["prepared"]["priceVersion"], 42)
