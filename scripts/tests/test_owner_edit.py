import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest


TOOLS = Path(__file__).resolve().parents[2] / "tools"


class OwnerEditTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.cwd = Path(temp.name)
        self.root = self.cwd / "copy"
        tools = self.root / "tools"
        tools.mkdir(parents=True)
        self.script = tools / "owner_edit.py"
        shutil.copyfile(TOOLS / self.script.name, self.script)
        self.plan = json.loads((TOOLS / "owner-edits/v0.7.1.json").read_bytes())
        self.assertEqual(self.plan["path"], "package-lock.json")
        self.assertEqual(self.plan["sha256"], "7dc6427017b333702c3cdfd5589521f50aeb085c41840d75290b73e18e8bf3cc")
        self.target = self.root / self.plan["path"]
        self.original = b'private\n\n  "version": "0.7.0",\nprivate\n\n\n\n\n      "version": "0.7.0",\n0.7.0'
        self.target.write_bytes(self.original)
        self.target.chmod(0o750)
        self.plan["sha256"] = hashlib.sha256(self.original).hexdigest()

    def cli(self, *args, ok=True):
        (self.root / "plan.json").write_text(json.dumps(self.plan))
        result = subprocess.run(
            [sys.executable, self.script, "plan.json", *args],
            cwd=self.cwd, capture_output=True, text=True, timeout=5,
        )
        self.assertEqual(result.returncode == 0, ok, result)
        self.assertNotIn("private", result.stdout + result.stderr)
        return result.stdout

    def test_preview_apply_repeat(self):
        before = self.target.stat()
        diff = self.cli()
        self.assertIn("--- a/package-lock.json\n+++ b/package-lock.json", diff)
        self.assertIn('-  "version": "0.7.0",\n+  "version": "0.7.1",', diff)
        self.assertIn('+      "version": "0.7.1",', diff)
        self.assertEqual(self.target.stat().st_ctime_ns, before.st_ctime_ns)
        self.cli("--apply")
        self.assertEqual(self.target.read_bytes(), self.original.replace(b"0.7.0", b"0.7.1", 2))
        after = self.target.stat()
        self.assertNotEqual(before.st_ino, after.st_ino)
        self.assertEqual(stat.S_IMODE(after.st_mode), 0o750)
        self.cli("--apply", ok=False)
        self.assertEqual(self.target.stat().st_ctime_ns, after.st_ctime_ns)

    def test_reject_stale_or_partial(self):
        self.cli("--app", ok=False)
        self.target.write_bytes(self.original + b"changed")
        self.cli("--apply", ok=False)
        self.assertEqual(self.target.read_bytes(), self.original + b"changed")
        self.target.write_bytes(self.original)
        self.plan["edits"][1]["old"] = "wrong"
        self.cli("--apply", ok=False)
        self.assertEqual(self.target.read_bytes(), self.original)

    def test_other_text(self):
        target = self.root / "tools/example.txt"
        target.write_bytes(b"private\r\nold\r\nprivate")
        self.plan = {
            "path": "tools/example.txt",
            "sha256": hashlib.sha256(target.read_bytes()).hexdigest(),
            "edits": [{"line": 2, "old": "old", "new": "новое"}],
        }
        self.cli("--apply")
        self.assertEqual(target.read_bytes(), "private\r\nновое\r\nprivate".encode())

    def test_unsafe_paths(self):
        (self.root / ".git").mkdir()
        (self.root / ".git/config").write_bytes(self.original)
        outside = self.cwd / "external"
        outside.write_bytes(self.original)
        (self.root / "link").symlink_to(outside)
        (self.root / "dir").symlink_to(self.cwd)
        os.link(outside, self.root / "hard")
        for path in ("../external", str(outside), ".git/config", "link", "dir/external", "hard"):
            with self.subTest(path=path):
                self.plan["path"] = path
                self.cli("--apply", ok=False)
                self.assertEqual((self.root / path).read_bytes(), self.original)


if __name__ == "__main__":
    unittest.main()
