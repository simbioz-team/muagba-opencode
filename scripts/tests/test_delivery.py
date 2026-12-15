"""Сквозной прогон через Git и локальный bare remote, без сети."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


class Delivery(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "repo"
        self.path.mkdir()
        self.target = "feature/demo"
        self.cmd("git", "init", "-qb", "develop")
        self.cmd("git", "config", "user.email", "test@example.org")
        self.cmd("git", "config", "user.name", "test")
        d = self.path / ".opencode"
        d.mkdir()
        for f in ("branch-rules.json", "land", "push-branch", "plugin-root"):
            shutil.copy(ROOT / "template/.opencode" / f, d)
        check = d / "check.sh"
        check.write_text("""#!/bin/sh
echo "${MUAGBA_GATE_EVENT:-$1}" >> "$LOG"
test ! -f bad
""")
        check.chmod(0o755)
        self.cmd("git", "add", ".")
        self.cmd("git", "commit", "-qm", "base")
        self.cmd("git", "init", "--bare", "-q", "../remote")
        self.cmd("git", "remote", "add", "origin", "../remote")
        self.cmd("python3", str(ROOT / "scripts/delivery_hooks.py"), "install")
        self.cmd("git", "switch", "-qc", self.target)

    def cmd(self, *args, fail=False):
        result = subprocess.run(args, cwd=self.path, capture_output=True, text=True,
                                env={**os.environ, "MUAGBA_PLUGIN_ROOT": str(ROOT),
                                     "LOG": str(self.path.parent / "checks")})
        self.assertEqual(result.returncode != 0, fail, (args, result.stderr, result.stdout))
        return result.stdout.strip()

    def task(self, i, filename=None):
        name = f"task/{self.target}/t{i:03d}"
        self.cmd("git", "switch", "-qc", name)
        (self.path / (filename or str(i))).touch()
        self.cmd("git", "add", ".")
        self.cmd("git", "commit", "-qm", name)
        sha = self.cmd("git", "rev-parse", "HEAD")
        self.cmd("git", "switch", "-q", self.target)
        return name + "@" + sha

    def test_batch_and_final(self):
        group = [self.task(i) for i in range(1, 6)]
        land = ("./.opencode/land", self.target)
        self.cmd(*land, *group[:4])
        self.assertFalse(self.cmd("git", "ls-remote", "--heads", "origin"))
        self.cmd(*land, group[4])
        first = self.cmd("git", "ls-remote", "--heads", "origin")
        self.assertEqual(first, self.cmd("git", "rev-parse", "HEAD") + "\trefs/heads/" + self.target)
        self.cmd(*land, self.task(6), "--final")
        self.cmd("./.opencode/push-branch", "--final")
        self.assertNotEqual(first, self.cmd("git", "ls-remote", "--heads", "origin"))
        self.assertEqual((self.path.parent / "checks").read_text().splitlines(),
                         ["SubagentStop"] * 8 + ["--ready"])

    def test_reject(self):
        self.cmd("git", "branch", "wip/foo", fail=True)
        self.cmd("git", "branch", "task/fix/other/t003", fail=True)
        self.cmd("git", "push", "origin", self.target, fail=True)
        before = self.cmd("git", "rev-parse", "HEAD")
        bad = self.task(1, "bad")
        for item in (bad, bad[:-1], bad.replace("demo", "other")):
            self.cmd("./.opencode/land", self.target, item, fail=True)
        self.assertEqual(self.cmd("git", "rev-parse", "HEAD"), before)
        self.assertTrue(list((self.path / ".git/muagba-delivery").glob("gate-*")))

    def test_failed_publication_is_retried_without_rechecking(self):
        task = self.task(1)
        hook = self.path.parent / "remote/hooks/pre-receive"
        hook.write_text("#!/bin/sh\nexit 1\n")
        hook.chmod(0o755)
        self.cmd("./.opencode/land", self.target, task, "--final", fail=True)
        hook.unlink()
        self.cmd("./.opencode/push-branch", "--final")
        self.assertIn(self.cmd("git", "rev-parse", "HEAD"), self.cmd("git", "ls-remote", "origin"))
        self.assertEqual((self.path.parent / "checks").read_text().splitlines(),
                         ["SubagentStop", "--ready"])

    def test_offline(self):
        self.cmd("git", "remote", "remove", "origin")
        self.cmd("./.opencode/land", self.target, self.task(1), "--final")
        self.assertTrue((self.path / "1").is_file())


if __name__ == "__main__":
    unittest.main()
