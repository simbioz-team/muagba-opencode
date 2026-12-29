#!/usr/bin/env python3
"""Базовый список разрешений из реально копируемого каркаса."""

import os
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
from preflight import bash_rules, by_rules  # noqa: E402
from frame_lock import guard  # noqa: E402
from setup_state import Ctx, pr_cycle_night  # noqa: E402
from template_sync import DIR_FLAGS, plan, sha, sync  # noqa: E402


class TemplatePermissionsTests(unittest.TestCase):
    def setUp(self):
        template = SCRIPTS.parent / "template"
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, {"HOME": home}):
            self.rules = bash_rules(template)

    def test_composed_read_only_commands(self):
        command = (
            "git worktree list; cat .opencode/full-check; "
            "grep -nE 'CI|гейт|полный' docs/workflow.md; "
            "ls .opencode/heavy*; find . -name harness.yml; "
            "cd docs; nl -ba workflow.md | head -n 10"
        )
        self.assertEqual(by_rules(command, self.rules)[0], "allow")

    def test_git_and_system_diagnostics(self):
        for command in (
            "git status; git diff; git rev-parse --show-toplevel; id; ps",
            "git status --short; git diff --stat; git rev-parse HEAD; id -u; ps aux",
            "readlink -f .opencode/check.sh",
            "git status --short; find . -name harness.yml; command -v uv; which uv; git remote",
            "find docs -name '*.md'; ls -a; list docs; read -r line; echo ready; mkdir -p scratch",
        ):
            with self.subTest(command=command):
                self.assertEqual(by_rules(command, self.rules)[0], "allow")

    def test_project_check_and_node_commands(self):
        for command in (
            "npm",
            "npx",
            "npm test && npx tsc --noEmit && ./.opencode/check.sh",
        ):
            with self.subTest(command=command):
                self.assertEqual(by_rules(command, self.rules)[0], "allow")

    def test_resource_and_service_diagnostics(self):
        for cmd in ("df", "df -h .", "free -m", "uptime", "nproc --all",
                    "git ls-tree -r HEAD", "git check-ignore -v docs/test.md"):
            self.assertEqual(by_rules(cmd, self.rules)[0], "allow", cmd)
        for prefix in ("systemctl ", "systemctl --user "):
            for args in ("status", "status demo.service --no-pager", "list-timers",
                         "is-active demo.service", "list-units --no-legend",
                         "show demo.slice -p TasksCurrent -p MemoryCurrent"):
                self.assertEqual(by_rules(prefix + args, self.rules)[0], "allow", args)
            for args in ("stop demo", "restart demo", "set-property demo MemoryMax=1G",
                         "show demo", "show-environment", "edit demo"):
                self.assertEqual(by_rules(prefix + args, self.rules)[0], "ask", args)
        self.assertEqual(by_rules("df -h", [*self.rules, ("df *", "deny")])[0], "deny")

    def test_repository_and_docker_diagnostics(self):
        for command in (
            "cat -n compose.yaml; cat .dockerignore deploy/Dockerfile; "
            "docker compose version; docker version --format '{{.Server.Version}}'",
            "cat .env.example; docker volume ls --filter name=docsys-integration; "
            "docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -E 'docsys|postgres'; "
            "docker network ls; docker volume inspect docsys-data; docker images; git status --short",
        ):
            with self.subTest(command=command):
                self.assertEqual(by_rules(command, self.rules)[0], "allow")

    def test_known_sed_print_only(self):
        self.assertEqual(by_rules("sed -n '1,120p' README.md", self.rules)[0], "allow")
        self.assertEqual(
            by_rules("sed -n '1,120p' README.md -i", self.rules)[0], "ask"
        )

    def test_read_only_steps_do_not_authorize_mutating_step(self):
        for command in (
            "git status; find . -name harness.yml -delete",
            "find ./docs -exec touch marker {} +",
            "find /outside -name harness.yml",
            "find ../outside -name harness.yml",
            "find -L docs -name harness.yml",
            "sort -o result.txt input.txt",
            "cat README.md > result.txt",
            "echo ready > result.txt",
            "cat -n /outside/README.md",
            "cat .env",
            "cat -n README.md .env.local",
            "nl -ba .env.local",
        ):
            with self.subTest(command=command):
                self.assertEqual(by_rules(command, self.rules)[0], "ask")

    def test_project_rule_overrides_default(self):
        rules = [*self.rules, ("nl *", "deny")]
        self.assertEqual(by_rules("git status; nl -ba README.md", rules)[0], "deny")

    def test_unmatched_step_does_not_hide_later_restriction(self):
        for command in (
            "unlisted-tool; git reset --hard HEAD",
            "unlisted-tool; find . -delete; git reset --hard HEAD",
            "docker volume ls; docker volume rm project-data",
            "docker version; git push --force origin feature/example",
        ):
            with self.subTest(command=command):
                self.assertEqual(by_rules(command, self.rules)[0], "ask")
        for command in ("unlisted-tool; git push --no-verify origin feature/x",
                        "git status; git push origin --no-verify HEAD"):
            self.assertEqual(by_rules(command, self.rules)[0], "deny")

    def test_night_probe_from_clean_scaffold(self):
        source = SCRIPTS.parent / "template" / ".opencode"
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            shutil.copytree(source, root / ".opencode")
            verdict = pr_cycle_night(Ctx(root))
            self.assertEqual(verdict.verdict, "ok", verdict.detail)
            protected = root / ".opencode/protected-paths.txt"
            self.assertIn(".opencode/claude-night", protected.read_text().splitlines())
            protected.write_text(protected.read_text().replace(".opencode/opencode-night\n", ""))
            self.assertIn(".opencode/opencode-night", pr_cycle_night(Ctx(root)).detail)

    def test_night_protection_sync_respects_project_ownership(self):
        source = SCRIPTS.parent / "template" / ".opencode"
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            shutil.copytree(source, root / ".opencode")
            protected = root / ".opencode/protected-paths.txt"
            previous = protected.read_text().replace(".opencode/opencode-night\n", "")
            protected.write_text(previous)
            updated, conflicts = sync(root, "fixture-v1")
            self.assertIn(".opencode/protected-paths.txt", updated)
            self.assertFalse(conflicts)
            self.assertEqual(pr_cycle_night(Ctx(root)).verdict, "ok")
            custom = protected.read_text() + "\n# Правило проекта\nlocal.cfg\n"
            protected.write_text(custom)
            self.assertFalse(guard(root))
            _updated, conflicts = sync(root, "fixture-v2")
            self.assertTrue(any(".opencode/protected-paths.txt" in msg for msg in conflicts))
            self.assertEqual(protected.read_text(), custom)

    def test_retired_file_requires_both_receipt_and_shipped_history(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            project = root / "project"
            frame = root / "sync"
            frame.mkdir()
            (project / ".opencode").mkdir(parents=True)
            confirmed = ".opencode/retired"
            edited = ".opencode/retired-edited"
            unknown = ".opencode/retired-unknown"
            mode_changed = ".opencode/retired-mode"
            old = b"old"
            for path, data in ((confirmed, old), (edited, b"custom"), (unknown, old), (mode_changed, old)):
                (project / path).write_bytes(data)
                (project / path).chmod(0o644)
            (project / mode_changed).chmod(0o600)
            receipt = project / ".opencode/muagba-sync.json"
            receipt.write_text(json.dumps({
                "version": "old", "written": {p: sha(old) for p in (confirmed, edited, mode_changed)},
            }))
            retired = (confirmed, edited, unknown, mode_changed)
            (frame / "manifest.json").write_text(json.dumps({
                "files": [], "retiredFiles": [{"path": p} for p in retired],
            }))
            (frame / "history.json").write_text(json.dumps({p: [sha(old)] for p in retired}))

            with patch("template_sync.SYNC", frame):
                fd = os.open(project, DIR_FLAGS)
                try:
                    changes, conflicts = plan(project, fd, "new")
                finally:
                    os.close(fd)
                self.assertEqual(changes[confirmed][0].data, old)
                self.assertIsNone(changes[confirmed][1])
                self.assertEqual((project / confirmed).read_bytes(), old)
                self.assertEqual(len(conflicts), 3)
                self.assertEqual(sync(project, "new")[0], [confirmed])
                self.assertEqual(sync(project, "new"), ([], []))
            self.assertFalse((project / confirmed).exists())
            self.assertEqual((project / edited).read_bytes(), b"custom")
            self.assertEqual((project / unknown).read_bytes(), old)
            self.assertEqual((project / mode_changed).stat().st_mode & 0o777, 0o600)

    def test_preview_diff_contains_only_the_managed_fragment(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            project = root / "project"
            frame = root / "sync"
            (project / ".opencode").mkdir(parents=True)
            (frame / "blocks").mkdir(parents=True)
            path = project / "AGENTS.md"
            path.write_text("# Private project\n<!-- muagba:begin base-rules -->\n"
                            "Old instructions.\n<!-- muagba:end base-rules -->\nPrivate notes.\n")
            (frame / "blocks/base-rules.md").write_text("New instructions.\n")
            (frame / "manifest.json").write_text(json.dumps({
                "files": [], "blocks": [{"id": "base-rules", "path": "AGENTS.md"}],
            }))
            (frame / "history.json").write_text(json.dumps({"block:base-rules": [sha(b"Old instructions.\n")]}))
            details = {}
            with patch("template_sync.SYNC", frame):
                fd = os.open(project, DIR_FLAGS)
                try:
                    changes, conflicts = plan(project, fd, "new", details=details)
                finally:
                    os.close(fd)
            self.assertFalse(conflicts)
            self.assertIn("-Old instructions.", details["AGENTS.md"])
            self.assertIn("+New instructions.", details["AGENTS.md"])
            self.assertNotIn("Private", "\n".join(details["AGENTS.md"]))
            self.assertIn(b"Private notes.\n", changes["AGENTS.md"][1].data)


if __name__ == "__main__":
    unittest.main()
